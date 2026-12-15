// Synthetic loads only. Use the same script in both trusted checkouts, after checking derived maps.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectRoot } from '../src/shared/project-root.ts';
import { agentContext } from '../tools/agent-context.ts';
import { prefetchPlan, readInstruction, registry } from '../tools/agent-registry.ts';
import { exportAgent } from '../tools/export-agent.ts';

const read = (file: string) => readInstruction(projectRoot, file).replaceAll('\r\n', '\n');
const size = (text: string) => ({ chars: Array.from(text).length, bytes: Buffer.byteLength(text) });
const host = read('.github/copilot-instructions.md');
const shared = ['PFinicio', 'PFduravel', 'PFcomum'];
const profiles = new Map<string, string>();
const batches = new Map<string, string>();
// Fixed comparison groups from the lean profiles, applied identically to the historical checkout.
const specific = new Set([
    'agent-router PFcatalogo',
    'agent-router PFtriagem',
    'jira-publisher PFcontrole',
    'source-discovery PFretorno',
]);
const durable: string[] = [];
const core: string[] = [];
const other: string[] = [];
const agents = Object.entries(registry.agents).map(([id, agent]) => {
    const text = read(agent.profile);
    profiles.set(id, text);
    const phases = new Set(Object.values(prefetchPlan(id)).flatMap(Object.values).filter(Boolean));
    for (const phase of phases) {
        const batch = agentContext(id, phase);
        batches.set(id + ' ' + phase, batch);
        if (shared.includes(phase)) durable.push(batch);
        const essential = phase === 'PFinicio' || phase === 'PFcomum' || specific.has(id + ' ' + phase);
        (essential ? core : other).push(batch);
    }
    const prefetch = text.split('\n## Pre-fetch\n')[1]!.split('\n## ')[0]!;
    const paths = prefetch.match(/\.github\/skills\/[\w./-]+\.md/g) ?? [];
    return {
        id,
        profile: size(text),
        body: size(text.replace(/^---\n[\s\S]*?\n---\n/, '')),
        phases: phases.size,
        skill_paths: paths.length,
    };
});

const packages = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-agents-'));
let independent = '';
try {
    for (const id of ['code-reviewer', 'docs-engineer']) {
        for (const mode of ['standalone', 'governed']) {
            const out = path.join(dir, id + '-' + mode);
            const manifest = await exportAgent(id, mode, out);
            const file = (name: string) => fs.readFileSync(path.join(out, name), 'utf8');
            const names = [...Object.keys(manifest.files), 'manifest.json'];
            packages.push({ id, mode, files: names.length, ...size(names.map(file).join('')) });
            if (id === 'code-reviewer' && mode === 'standalone') {
                independent = file(manifest.host.profile) + file(manifest.dependencies.skill);
            }
        }
    }
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}

// Each activation starts cold. Within a context a phase is paid for only once.
function activate(id: string, ...additional: string[]) {
    const phases = new Set([...shared, ...additional]);
    const loads = [...phases].map((phase) => {
        const batch = batches.get(id + ' ' + phase);
        assert(batch, id + ' ' + phase);
        return batch;
    });
    return { text: host + profiles.get(id)! + loads.join(''), calls: loads.length };
}
const root = (...phases: string[]) => activate('agent-root', ...phases);
const router = activate('agent-router', 'PFcatalogo', 'PFtriagem');
const support = ['PFsuporte', 'PFselecao', 'PFpreparo', 'PFconsulta', 'PFresposta'];
const prompt = (mode: string, ...extras: string[]) =>
    activate('prompt-engineer', 'PFrefinar', 'PFsintese', mode, 'PFselecao', 'PFpublicar', ...extras);
const consultant = (action: string, ...extras: string[]) =>
    activate('notebooklm-consultant', action, 'PFretorno', 'PFresposta', 'PFprojecao', ...extras);
const validation = ['PFinspecao', 'PFprojecao', 'PFparecer', 'PFdesenho'];
const publisher = (action: string) => activate('jira-publisher', 'PFcontrole', 'PFformato', 'PFcloud', action);
const inquiry = [router, prompt('PFsuporte'), consultant('PFconsulta')];
function scenario(name: string, ...contexts: ReturnType<typeof activate>[]) {
    return {
        name,
        ...size(contexts.map((context) => context.text).join('')),
        calls: contexts.reduce((sum, context) => sum + context.calls, 0),
    };
}

// PFcatalogo grants the router the whole catalog. Compare an equivalent successful literal read.
const catalog = '.github/agents/catalog.yaml';
assert(Object.values(prefetchPlan('agent-router')[catalog]!).every((phase) => phase === 'PFcatalogo'));
const map = 'docs/agent-prefetch/agent-router.md';
const usesMap = profiles.get('agent-router')!.includes(map);
const alternate = usesMap
    ? (await import('../tools/agent-prefetch.ts')).verifiedPrefetchMap('agent-router').content
    : '';
const scenarios = [
    scenario('DIRECT', root(), router),
    scenario('SUPPORT_NOTEBOOK', root(...support), ...inquiry),
    scenario(
        'SUPPORT_EXTERNAL_NOTEBOOK',
        root(...support, 'PFdescoberta', 'PFevidencias'),
        router,
        activate('source-discovery', 'PFretorno', 'PFjira', 'PFanexos', 'PFevidencias'),
        prompt('PFincidente', 'PFevidencias'),
        consultant('PFconsulta', 'PFevidencias'),
    ),
    scenario(
        'NOTEBOOK_CATALOG',
        root('PFsuporte', 'PFselecao'),
        router,
        activate('prompt-engineer', 'PFselecao', 'PFprojecao'),
    ),
    scenario(
        'LT_NOTEBOOK',
        root('PFlt', 'PFselecao', 'PFpreparo', 'PFconsulta', 'PFresposta', 'PFretomar', 'PFdecisao'),
        router,
        prompt('PFsolucao', 'PFlt'),
        consultant('PFconsulta', 'PFlt'),
        activate('lt-code-validator', ...validation),
    ),
    scenario(
        'MARKDOWN_FILE',
        root(...support, 'PFretomar', 'PFdecisao', 'PFentrega'),
        ...inquiry,
        activate('docs-engineer', 'PFmodelo', 'PFtutorial', 'PFarquivo'),
    ),
    scenario(
        'IMPLEMENTATION',
        root('PFretomar', 'PFdecisao', 'PFexecucao'),
        router,
        activate('lt-code-validator', ...validation, 'PFexecucao'),
        activate('code-implementer', 'PFimplementar'),
        activate('code-reviewer'),
    ),
    scenario(
        'JIRA_UPDATE',
        root('PFretomar', 'PFentrega'),
        router,
        activate('docs-engineer', 'PFjira', 'PFbug', 'PFformato', 'PFcloud'),
        publisher('PFprevia'),
        publisher('PFaplicar'),
    ),
    scenario(
        'RECOVER_CONSULTATION',
        root('PFretomar', 'PFsuporte', 'PFconsulta', 'PFresposta'),
        consultant('PFrecuperar'),
    ),
    scenario('RESUME', root('PFretomar')),
    scenario('FALLBACK', root(), activate('agent-router'), {
        text: alternate + read(catalog),
        calls: usesMap ? 3 : 2,
    }),
    scenario('STANDALONE', { text: independent, calls: 1 }),
];

const count = Number(process.argv.find((arg) => arg.startsWith('--samples='))?.split('=')[1] ?? 5);
assert(Number.isSafeInteger(count) && count > 0);
const cli = ['agent-root PFinicio', 'agent-router PFtriagem', 'notebooklm-consultant PFconsulta'].map((key) => {
    const ms = Array.from({ length: count + 1 }, () => {
        const start = performance.now();
        const result = execFileSync(process.execPath, ['tools/agent-context.ts', ...key.split(' ')], {
            cwd: projectRoot,
            encoding: 'utf8',
            windowsHide: true,
        });
        const elapsed = performance.now() - start;
        assert.equal(result, batches.get(key) + '\n');
        return elapsed;
    }).slice(1);
    return { key, ms };
});
console.log(
    JSON.stringify({
        node: process.version,
        agents,
        global: size(read('AGENTS.md')),
        host: size(host),
        packages,
        scenarios,
        cli,
        durable: { pairs: durable.length, ...size(durable.join('')) },
        essential: { pairs: core.length, ...size(core.join('')) },
        conditional: { pairs: other.length, ...size(other.join('')) },
        digest: Object.fromEntries(
            [...batches].map(([key, text]) => [key, createHash('sha256').update(text).digest('hex')]),
        ),
    }),
);
