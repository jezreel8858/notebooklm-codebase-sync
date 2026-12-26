import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { agentContext } from '../tools/agent-context.ts';

const read = (file: string) => fs.readFileSync(path.join(projectRoot, file), 'utf8');
const catalog = parse(read('.github/agents/catalog.yaml')) as {
    agents: Record<string, { profile: string }>;
};

test('workflow mutation and context tools follow the declared root and specialist responsibilities', () => {
    for (const [agent, entry] of Object.entries(catalog.agents)) {
        const profile = read(entry.profile);
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(profile);
        assert(frontmatter, agent);
        const { tools } = parse(frontmatter[1]!) as { tools: string[] };
        const workflowTools = tools.filter((tool) => tool.startsWith('workflow-contract/')).sort();
        assert.deepEqual(
            workflowTools,
            (agent === 'agent-root'
                ? [
                      'check_workflow',
                      'prepare_workflow',
                      'read_workflow_context',
                      'record_workflow',
                      'resume_workflow',
                      'recover_local_report',
                  ]
                : [
                      'read_workflow_context',
                      'submit_workflow_result',
                      ...(agent === 'prompt-engineer'
                          ? ['prepare_local_consultation', 'resolve_local_context']
                          : agent === 'artifact-consultant'
                            ? [
                                  'prepare_local_consultation',
                                  'recover_local_report',
                                  'search_local_evidence',
                                  'read_local_evidence',
                                  'finalize_local_report',
                              ]
                            : []),
                  ]
            )
                .map((tool) => 'workflow-contract/' + tool)
                .sort(),
            agent,
        );
        for (const eol of ['\n', '\r\n']) {
            const text = profile.replace(/\r?\n/g, eol);
            const prefetch = text.split(/\r?\n## Pre-fetch\r?\n/)[1]?.split(/\r?\n## /)[0];
            assert(prefetch?.includes('- `PFduravel` — '), agent);
        }
    }
});

test('durable context batches include only the applicable lifecycle and preserve instruction size bounds', () => {
    for (const agent of Object.keys(catalog.agents)) {
        const context = agentContext(agent, 'PFduravel');
        assert.match(context, /docs\/workflow-lifecycle\.md:/);
        assert.match(context, /## Identidade e limites/);
        assert(Buffer.byteLength(context) <= 15 * 1024, agent);
        for (const block of context.split('\n\n')) assert(Buffer.byteLength(block) < 3800, agent);
        if (agent === 'agent-root') {
            assert.match(context, /## Execução pela raiz/);
            assert.match(context, /## Retomada e reconciliação/);
            assert.doesNotMatch(context, /## Contexto e retorno do especialista/);
            assert.doesNotMatch(context, /## Vínculo nos helpers de consulta/);
        } else {
            assert.match(context, /## Contexto e retorno do especialista/);
            assert.doesNotMatch(context, /## Execução pela raiz|## Retomada e reconciliação/);
            const helper = agent === 'prompt-engineer' || agent === 'notebooklm-consultant';
            assert.equal(context.includes('## Vínculo nos helpers de consulta'), helper, agent);
        }
        assert.doesNotMatch(context, /## Ativação e compatibilidade/);
    }
});
