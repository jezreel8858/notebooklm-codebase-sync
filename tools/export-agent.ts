import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { hasErrorCode, isRecord } from '../src/shared/validation.ts';
import { prefetchFile, prefetchFiles, readInstruction, registry } from './agent-registry.ts';
import { verifiedPrefetchMap } from './agent-prefetch.ts';

type Files = Map<string, string>;
const sha = (content: string) => createHash('sha256').update(content).digest('hex');
const read = (file: string) => readInstruction(projectRoot, file).replaceAll('\r\n', '\n');
const digests = (files: Files) => Object.fromEntries([...files].map(([name, body]) => [name, sha(body)]));

function requireValid(value: unknown, code: string): asserts value {
    if (!value) throw new Error('EXPORT_' + code);
}

// Portable instructions are public text. Do not preserve external URLs
// (including fragments, credentials and signed query strings) in the bundle.
function publicText(content: string) {
    requireValid(
        !/[\x00-\x08\x0b\x0c\x0e-\x1f]|-----BEGIN [\w ]*PRIVATE KEY-----|(?:authorization|api[_-]?key|access[_-]?token)\s*[:=]/i.test(
            content,
        ),
        'PRIVATE',
    );
    requireValid(!/[a-z][\w+.-]*:\/\/|^\s*\[[^\]]+\]\s*:|<[^>]*\b(?:src|href)\s*=|\]\s+\(/im.test(content), 'LINK');
}

function profile(content: string, expected: string) {
    publicText(content);
    requireValid(!content.includes(']('), 'LINK');
    const header = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(content);
    requireValid(header, 'PROFILE');
    const config: unknown = parse(header[1]!, { maxAliasCount: 0 });
    requireValid(
        isRecord(config) &&
            config.name === expected &&
            typeof config.description === 'string' &&
            config.description.trim(),
        'PROFILE',
    );
    const tools: unknown = config.tools;
    requireValid(
        Array.isArray(tools) && tools.every((tool) => typeof tool === 'string' && /^[\w/-]+$/.test(tool)),
        'TOOLS',
    );
    return { config, tools: tools as string[], body: header[2]! };
}

// Only explicit, local Markdown dependencies from the same skill and its declared
// Pre-fetch are packageable. Reference definitions and remote links are rejected.
export function technicalFiles(skill: string, allowed: string[], source: (path: string) => string) {
    requireValid(/^\.github\/skills\/[a-z0-9-]+\/SKILL\.md$/.test(skill), 'SKILL');
    const files: Files = new Map();
    const pending = new Set<string>();
    function visit(file: string) {
        requireValid(!pending.has(file), 'CYCLE');
        if (files.has(file)) return;
        requireValid(allowed.includes(file), 'DEPENDENCY');
        pending.add(file);
        const content = source(file);
        requireValid(content.trim(), 'DEPENDENCY');
        publicText(content);
        files.set(file, content);
        for (const link of content.matchAll(/\]\(([^)]*)\)/g)) {
            const target = link[1]!;
            requireValid(/^(?:references\/)?[a-z0-9-]+\.md$/.test(target), 'LINK');
            visit(path.posix.join(path.posix.dirname(file), target));
        }
        pending.delete(file);
    }
    visit(skill);
    return files;
}

function revision() {
    const [root, head] = execFileSync('git', ['rev-parse', '--show-toplevel', 'HEAD'], {
        cwd: projectRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
    })
        .trim()
        .split(/\r?\n/);
    requireValid(root && !path.relative(projectRoot, root) && head && /^[a-f0-9]{40,64}$/.test(head), 'REVISION');
    return head;
}

function installation(name: string, standalone: boolean) {
    const binding = standalone
        ? 'A seleção pelo desenvolvedor deve ser explícita para uma tarefa independente. Exija política local e acesso efetivamente restrito a leitura. Entregue no chat. Bloqueie vínculo governado, inclusive após falha do MCP.'
        : 'Exija runtime instalado com fingerprint e dependências do manifesto, inclusive o mapa de leitura alternativa do perfil, Node compatível, catálogo com o mesmo binding, Pre-fetch e MCP workflow-contract. Só opere com reserva, context_ref e registro durável. Não substitua a governança existente.';
    return [
        '# Instalação de ' + name,
        '',
        'Confira a origem e os SHA-256 do manifest.json antes de instalar. Revise AGENTS.md, instruções Copilot, modelo, ferramentas efetivas e território do consumidor. Em conflito ou ausência de capacidade, pare.',
        '',
        binding,
        '',
        'Integre apenas os arquivos declarados em .github, preservando a estrutura. Não sobrescreva arquivos. Reutilize dependências idênticas. O perfil não isola o sistema de arquivos.',
        '',
    ].join('\n');
}

function requirements(helpers: string[]) {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    requireValid(
        isRecord(pkg) && isRecord(pkg.engines) && typeof pkg.engines.node === 'string' && isRecord(pkg.scripts),
        'PACKAGE',
    );
    const scripts = new Map<string, string>();
    for (const name of helpers) {
        const command = pkg.scripts[name];
        requireValid(Object.hasOwn(pkg.scripts, name) && typeof command === 'string' && command.trim(), 'HELPER');
        scripts.set(name, command);
    }
    return { node: pkg.engines.node, npm_scripts_sha256: digests(scripts) };
}

async function bundle(id: string, mode: string) {
    requireValid(mode === 'standalone' || mode === 'governed', 'MODE');
    const agent = Object.hasOwn(registry.agents, id) && registry.agents[id];
    requireValid(agent && agent.enabled && agent.role === 'specialist' && agent.portable, 'UNAVAILABLE');
    const { skill, standalone } = agent.portable;
    const prefetch = prefetchFiles(id);
    requireValid(
        agent.contract &&
            agent.contract.startsWith(path.posix.dirname(skill) + '/') &&
            prefetch.includes(agent.contract),
        'CONTRACT',
    );
    const files = technicalFiles(skill, prefetch, read);
    const original = read(agent.profile);
    const governed = profile(original, id);
    const model = governed.config.model;
    requireValid(typeof model === 'string' && model.trim(), 'MODEL');

    const independent = mode === 'standalone';
    const name = independent ? id + '-standalone' : id;
    const output = '.github/agents/' + name + '.agent.md';
    const prerequisites = new Map<string, string>();
    let tools = governed.tools;
    if (independent) {
        requireValid(standalone === path.posix.join(path.posix.dirname(skill), 'references/standalone.md'), 'BINDING');
        const host = profile(read(standalone), name);
        requireValid(
            Object.keys(host.config).every((key) => ['name', 'description', 'tools'].includes(key)) &&
                host.tools.length === 1 &&
                host.tools[0] === 'read_file' &&
                governed.tools.includes('read_file') &&
                host.body.includes(skill),
            'BINDING',
        );
        tools = host.tools;
        files.set(output, '---\n' + stringify({ ...host.config, model }) + '---\n' + host.body);
    } else {
        requireValid(
            governed.tools.includes('workflow-contract/read_workflow_context') &&
                governed.tools.includes('workflow-contract/submit_workflow_result'),
            'MCP',
        );
        const map = verifiedPrefetchMap(id);
        const triggers = new Set(governed.body.match(/\bPF[a-z][a-z0-9]*\b/g));
        requireValid(
            map.phases.size === triggers.size && [...map.phases].every((phase) => triggers.has(phase)),
            'PREFETCH',
        );
        const references = new Set(governed.body.match(/docs\/agent-prefetch\/[^\s`]+/g));
        requireValid(
            map.file === 'docs/agent-prefetch/' + id + '.md' && references.size === 1 && references.has(map.file),
            'PREFETCH_MAP',
        );
        prerequisites.set(map.file, map.content);
        files.set(output, original);
        for (const file of new Set([
            ...prefetch,
            '.github/agents/catalog.yaml',
            prefetchFile,
            '.github/copilot-instructions.md',
        ])) {
            if (!files.has(file)) prerequisites.set(file, read(file));
        }
    }
    const runtime = independent
        ? null
        : {
              ...requirements(agent.portable.helpers ?? []),
              workflow_contract_sha256: (await import('./workflow-contract-version.ts')).workflowContractHash(),
              contracts: agent.contracts,
              prefetch: agent.prefetch,
              prefetch_command: 'node tools/agent-context.ts',
              requires_lf_sha256: digests(prerequisites),
          };
    files.set('INSTALL.md', installation(name, independent));
    const manifest = {
        schema: 'agent-package-v1',
        agent: id,
        mode,
        source_revision: revision(),
        host: {
            name: 'GitHub Copilot',
            profile: output,
            model,
            tools,
            requires: 'Política local e território autorizado',
        },
        dependencies: { skill, runtime },
        files: digests(files),
    };
    files.set('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
    return { files, manifest };
}

function directory(folder: string) {
    const stat = fs.lstatSync(folder);
    requireValid(
        stat.isDirectory() && !stat.isSymbolicLink() && !path.relative(folder, fs.realpathSync.native(folder)),
        'REDIRECT',
    );
}

function destination(out: string) {
    requireValid(
        out &&
            !/^(?:[\\/]{2}|[A-Za-z]:(?![\\/]))/.test(out) &&
            !out
                .replace(/^[A-Za-z]:[\\/]/, '')
                .split(/[\\/]/)
                .some(
                    (name) =>
                        name !== '.' &&
                        (name === '..' ||
                            /[<>:"|?*\x00-\x1f]|[. ]$/.test(name) ||
                            /^(?:com\d|lpt\d|prn|con|aux|nul)(?:\.|$)/i.test(name)),
                ),
        'PATH',
    );
    const folder = path.resolve(out);
    const relative = path.relative(projectRoot, folder);
    requireValid(path.isAbsolute(relative) || relative.startsWith('..' + path.sep), 'OUTSIDE_REQUIRED');
    directory(path.dirname(folder));
    return folder;
}

// Create a fresh directory only. During verification compare against trusted
// source bytes, never consume paths or metadata from the package as authority.
function materialize(folder: string, files: Files, verify: boolean) {
    if (!verify) fs.mkdirSync(folder, { mode: 0o700 });
    directory(folder);
    const directories = new Map<string, Set<string>>([[folder, new Set()]]);
    for (const [file, content] of files) {
        const parts = file.split('/');
        const leaf = parts.pop()!;
        let parent = folder;
        for (const part of parts) {
            directories.get(parent)!.add(part);
            parent = path.join(parent, part);
            if (!directories.has(parent)) {
                if (!verify) fs.mkdirSync(parent, { mode: 0o700 });
                directories.set(parent, new Set());
            }
            directory(parent);
        }
        const target = path.join(parent, leaf);
        directories.get(parent)!.add(leaf);
        if (verify) {
            const stat = fs.lstatSync(target);
            requireValid(
                stat.isFile() &&
                    stat.nlink === 1 &&
                    stat.size === Buffer.byteLength(content) &&
                    fs.readFileSync(target).equals(Buffer.from(content)),
                'INTEGRITY',
            );
        } else fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
    }
    for (const [parent, children] of directories) {
        const actual = fs.readdirSync(parent);
        requireValid(actual.length === children.size && actual.every((file) => children.has(file)), 'UNDECLARED');
    }
}

export async function exportAgent(id: string, mode: string, out: string, verify = false) {
    const folder = destination(out);
    const { files, manifest } = await bundle(id, mode);
    materialize(folder, files, verify);
    return manifest;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    try {
        const [id, modeKey, mode, outKey, out, flag, ...rest] = process.argv.slice(2);
        requireValid(
            id &&
                modeKey === '--mode' &&
                mode &&
                outKey === '--out' &&
                out &&
                (flag === undefined || flag === '--verify') &&
                !rest.length,
            'ARGUMENTS',
        );
        const manifest = await exportAgent(id, mode, out, !!flag);
        console.log(
            JSON.stringify({
                agent: id,
                mode,
                action: flag ? 'VERIFIED' : 'EXPORTED',
                files: Object.keys(manifest.files).length,
            }),
        );
    } catch (error) {
        const code =
            error instanceof Error && /^(?:EXPORT|REGISTRY|WORKFLOW_CONTRACT)_[A-Z_]+$/.test(error.message)
                ? error.message
                : hasErrorCode(error, 'EEXIST')
                  ? 'EXPORT_COLLISION'
                  : hasErrorCode(error, 'ENOENT')
                    ? 'EXPORT_MISSING'
                    : 'EXPORT_FAILED';
        console.error(
            code +
                ' Confira o perfil, as dependências, a revisão e o destino externo. Não utilize pacotes incompletos.',
        );
        process.exitCode = 1;
    }
}
