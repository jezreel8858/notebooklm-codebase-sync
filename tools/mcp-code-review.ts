import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CopilotClient, RuntimeConnection, defineTool, type CreateSessionOptions } from '@microsoft/copilot-sdk';
import { parse } from 'yaml';
import { z } from 'zod';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { sha256 } from '../src/shared/identity.ts';
import type { Excerpt } from './mcp-repository-evidence.ts';
import { identifiedExcerpts } from './mcp-evidence-ids.ts';
import { identifyClaims, identifyRequirements } from './mcp-claim-ids.ts';
import { lookupName, lookupLimits, lookupParams, type GitLookup } from './mcp-git-lookup.ts';
import {
    graphNames,
    graphDescriptions,
    graphParams,
    graphLimits,
    graphInstructions,
    type GraphLookup,
} from './mcp-graph-lookup.ts';

export function reviewerProfile() {
    const file = fs
        .readFileSync(path.join(import.meta.dirname, 'mcp-code-review.agent.md'), 'utf8')
        .replaceAll('\r\n', '\n');
    const header = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(file);
    if (!header) throw Error('REVIEW_PROFILE');
    const meta = z
        .strictObject({
            name: z.literal('mcp-code-review'),
            model: z.literal('mai-code-2'),
            description: z.string().min(1),
            tools: z.array(z.never()).length(0),
        })
        .parse(parse(header[1]!));
    return { ...meta, skills: [], modelPolicy: 'required' as const, prompt: header[2]!.trim() };
}

export function restrictedSession(
    workingDirectory: string,
    agent = reviewerProfile(),
    git?: GitLookup,
    graph?: GraphLookup,
): CreateSessionOptions {
    if (graph && !git) throw Error('SESSION_NOT_RESTRICTED');
    const gitTools = git
        ? [
              defineTool(lookupName, {
                  description: `Leia apenas o Git congelado por arquivo e linha ou texto literal. Até ${lookupLimits.queries} consultas de ${lookupLimits.lines} linhas, ${lookupLimits.bytes} bytes no total. Não há acesso ao sistema de arquivos.`,
                  parameters: lookupParams,
                  defer: 'never',
                  skipPermission: true,
                  handler: (args) => git.lookup(args),
              }),
          ]
        : [];
    const graphTools = graph
        ? graphNames.map((name) =>
              defineTool(name, {
                  description: graphDescriptions[name],
                  parameters: graphParams,
                  defer: 'never',
                  skipPermission: true,
                  handler: (args) => graph.lookup(name, args),
              }),
          )
        : [];
    const definitions = [...gitTools, ...graphTools];
    const names = definitions.map((d) => d.name);
    return {
        model: agent.model,
        workingDirectory,
        enableConfigDiscovery: false,
        tools: {
            definitions,
            availableTools: names.map((name) => 'custom:' + name),
            excludedTools: ['builtin:*', 'mcp:*', ...(git ? [] : ['custom:*'])],
        },
        agents: {
            selected: agent.name,
            definitions: [
                { ...agent, tools: names, prompt: graph ? agent.prompt + '\n\n' + graphInstructions : agent.prompt },
            ],
            includedBuiltinAgents: [],
        },
        skills: { enabled: false },
        extensions: { enabled: false },
        instructions: { skipCustomInstructions: true },
        mcp: { enableApps: false, servers: {} },
        git: { enableHostGitOperations: false },
        state: { infiniteSessions: { enabled: false }, enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
        permissions: { onRequest: () => ({ kind: 'denied-interactively-by-user' }) },
    };
}

// Whitelist the entire model input. Never pass the MCP transport, source
// documents, manifest, local paths, tool results or the notebook identifier.
export function reviewInput(
    question: string,
    answer: string,
    notes: { row: number; status: string; reasons: string[] }[],
    excerpts: Excerpt[],
    omitted: number,
) {
    if (!excerpts.length || !question.trim() || !answer.trim()) throw Error('MISSING_EVIDENCE');
    const sanitize = createDiagnosticSanitizer();
    const sanitizedAnswer = sanitize(answer);
    const sanitizedQuestion = sanitize(question);
    const requirements = identifyRequirements(sanitizedQuestion);
    if (!requirements.index.size) throw Error('MISSING_EVIDENCE');
    const prompt = JSON.stringify({
        question: requirements.passages,
        answer: identifyClaims(sanitizedAnswer).passages,
        coordinates: notes.map(({ row, status, reasons }) => ({ row, status, reasons })),
        repositories: identifiedExcerpts(excerpts),
        omitted,
    });
    if (Buffer.byteLength(prompt) > 128 * 1024) throw Error('REVIEW_INPUT_LIMIT');
    return { prompt, answer: sanitizedAnswer, question: sanitizedQuestion };
}

export async function runReviewer(
    prompt: string,
    reserve: (profileHash: string) => void,
    checkOnly = false,
    git?: GitLookup,
    graph?: GraphLookup,
) {
    const agent = reviewerProfile();
    const base = fs.realpathSync.native(os.tmpdir());
    const sandbox = fs.mkdtempSync(path.join(base, 'mcp-code-review-'));
    const client = new CopilotClient({
        mode: 'empty',
        runtime: RuntimeConnection.forSpawnedStdio({ baseDirectory: sandbox }),
        github: { useLoggedInUser: true },
    });
    const usage: {
        model: string;
        input: number | undefined;
        output: number | undefined;
        nanoAiu: number | undefined;
    }[] = [];
    let unexpectedTool = false;
    try {
        await client.start();
        const matches = (await client.listModels()).filter(
            (m) => m.id === agent.model && m.policy?.state === 'enabled',
        );
        if (matches.length !== 1) throw Error('MODEL_UNAVAILABLE');
        const options = restrictedSession(sandbox, agent, git, graph);
        const expected = options.tools!.definitions!.map((t) => t.name);
        const session = await client.createSession({
            ...options,
            events: {
                onEvent: (e) => {
                    if (e.type === 'assistant.usage')
                        usage.push({
                            model: e.data.model,
                            input: e.data.inputTokens,
                            output: e.data.outputTokens,
                            nanoAiu: e.data.copilotUsage?.totalNanoAiu,
                        });
                    if (
                        e.type === 'tool.execution_start' &&
                        (!expected.includes(e.data.toolName) || e.data.mcpServerName)
                    )
                        unexpectedTool = true;
                },
            },
        });
        try {
            const { agent: selected } = await session.rpc.agent.getCurrent();
            const model = await session.rpc.model.getCurrent();
            const { tools } = await session.rpc.tools.getCurrentMetadata();
            if (
                selected?.name !== agent.name ||
                model.modelId !== agent.model ||
                model.providerId !== 'copilot' ||
                !tools ||
                tools.length !== expected.length ||
                tools.some((t) => t.mcpServerName) ||
                expected.some((name) => !tools.some((t) => t.name === name))
            )
                throw Error('SESSION_NOT_RESTRICTED');
            if (checkOnly) return;
            const profile = git ? { agent, tool: lookupName, limits: lookupLimits } : agent;
            reserve(
                sha256(
                    JSON.stringify(
                        graph
                            ? { profile, graphInstructions, graphNames, graphLimits, version: graph.receipt().version }
                            : profile,
                    ),
                ),
            );
            const start = Date.now();
            const response = await session.sendAndWait(
                {
                    prompt,
                    ...(git ? { maxToolTurns: lookupLimits.queries + (graph ? graphLimits.queries : 0) + 1 } : {}),
                },
                300000,
            );
            const text = response?.data.content?.trim();
            if (!text || unexpectedTool || usage.some((x) => x.model !== agent.model))
                throw Error('REVIEW_UNCONFIRMED');
            return {
                agent: agent.name,
                model: agent.model,
                provider: model.providerId,
                tools: tools.map((t) => t.name),
                ...(git ? { lookups: git.receipt() } : {}),
                ...(graph ? { graph: graph.receipt() } : {}),
                usage,
                elapsedMs: Date.now() - start,
                modelUsageVerified: usage.length > 0,
                raw: createDiagnosticSanitizer()(text),
            };
        } finally {
            await session.disconnect();
        }
    } finally {
        await client.stop();
        if (
            path.dirname(sandbox) === base &&
            path.basename(sandbox).startsWith('mcp-code-review-') &&
            fs.realpathSync.native(sandbox) === sandbox
        )
            fs.rmSync(sandbox, { recursive: true, force: true });
    }
}
