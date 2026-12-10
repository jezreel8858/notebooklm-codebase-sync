'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashIdentity, sanitizeSegment } = require('./_lib_config');
const { countWords } = require('./_lib_limits');
const { compare, permalink, relativePath, sha256 } = require('./_lib_snapshot');
const { writeJsonAtomic } = require('./_lib_runtime');

const SCHEMA_VERSION = 1;
const NAME_POLICY = 1;
const PRODUCER = `notebooklm-codebase-sync@${require('../package.json').version}`;
const MANIFEST = 'manifest.json';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const graphLimitations = 'Local exato da chamada não informado pelo grafo. ' +
    'As coordenadas de nós são definições. analyzer_confidence é o escore original, sem interpretação probabilística. ' +
    'Campos dinâmicos ausentes deixam o comportamento dinâmico indeterminado.';

function evidenceProfile(profile) {
    const output = profile.output ?? {};
    const flags = ['removeComments', 'removeEmptyLines', 'compress', 'showLineNumbers', 'truncateBase64'];
    const invalid = [
        ...flags.filter((key) => output[key] !== undefined && output[key] !== false).map((key) => `output.${key}`),
        ...['includeDiffs', 'includeLogs'].filter((key) => output.git?.[key]).map((key) => `output.git.${key}`),
    ];
    if (profile.input?.processors !== undefined &&
        (!Array.isArray(profile.input.processors) || profile.input.processors.length)) invalid.push('input.processors');
    if (profile.security?.enableSecurityCheck !== undefined && profile.security.enableSecurityCheck !== true) {
        invalid.push('security.enableSecurityCheck');
    }
    if (output.patterns?.some((pattern) => pattern.compress)) invalid.push('output.patterns.compress');
    if (invalid.length) throw new Error(`Opções incompatíveis com evidência verificável: ${invalid.join(', ')}`);
    const { filePath, splitOutput, instructionFilePath, ...canonicalOutput } = output;
    return {
        ...profile,
        output: {
            ...canonicalOutput, ...Object.fromEntries(flags.map((key) => [key, false])),
            style: 'json', files: true, filePathStyle: 'target-relative', copyToClipboard: false,
            git: { ...output.git, sortByChanges: false, includeDiffs: false, includeLogs: false },
        },
        security: { ...profile.security, enableSecurityCheck: true },
    };
}

function decodeFile(snapshot, entry) {
    const bytes = fs.readFileSync(path.join(snapshot.root, entry.path));
    if (sha256(bytes) !== entry.raw_sha256) throw new Error(`Bytes do snapshot alterados: ${entry.path}`);
    let decoded;
    try {
        decoded = decoder.decode(bytes);
    } catch {
        throw new Error(`Encoding não suportado (esperado UTF-8): ${entry.path}`);
    }
    const bom = decoded.startsWith('\uFEFF');
    const text = bom ? decoded.slice(1) : decoded;
    const terminal_newline = text.endsWith('\n');
    const lines = text ? text.split('\n') : [];
    if (terminal_newline) lines.pop();
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < lines.length - Number(!terminal_newline); i++) {
        if (lines[i].endsWith('\r')) {
            crlf++;
            lines[i] = lines[i].slice(0, -1);
        } else {
            lf++;
        }
    }
    return { lines, encoding: 'utf-8', bom, newline: crlf && lf ? 'mixed' : crlf ? 'CRLF' : lf ? 'LF' : 'none',
        terminal_newline, line_count: lines.length, repomixText: text.trim() };
}

function emptyCodeCoverage(detail) {
    return Object.assign(new Error(`EMPTY_CODE_COVERAGE: ${detail}`), { code: 'EMPTY_CODE_COVERAGE' });
}

function selectCode(snapshot, result) {
    const files = result?.files;
    if (files === null || typeof files !== 'object' || Array.isArray(files)) {
        throw new Error('O JSON do Repomix deve conter files como objeto de caminho para string.');
    }
    const paths = Object.keys(files).sort(compare);
    if (!paths.length) throw emptyCodeCoverage('A seleção do Repomix está vazia.');
    const selected = new Map();
    for (const file of paths) {
        const entry = snapshot.inventory.get(relativePath(file));
        if (!entry || entry.reason || typeof files[file] !== 'string') {
            throw new Error(`Arquivo do Repomix fora do snapshot materializado: ${file}`);
        }
        const { repomixText, ...original } = decodeFile(snapshot, entry);
        if (files[file] !== repomixText) throw new Error(`Divergência entre Repomix e bytes originais: ${file}`);
        selected.set(file, { ...entry, ...original, inclusion: 'included' });
    }
    return selected;
}

function generationMetadata(snapshot, task, profiles, versions, generator, schema = SCHEMA_VERSION) {
    const metadata = {
        artifact_schema_version: schema, producer: PRODUCER, ...snapshot.meta,
        profile: task.profile, profile_fingerprint: hashIdentity(profiles), tools: versions, generator,
        naming_policy: NAME_POLICY, source: task.sourceName,
        coverage_mode: task.enableRepomix ? (task.enableCodegraph ? 'code_and_graph' : 'code_only') : 'graph_only',
        packaging: { ...task.limits, targetSourceWords: task.targetSourceWords, moduleRoots: task.moduleRoots },
    };
    return { ...metadata, generation_id: hashIdentity(metadata) };
}

function transportMarker(record) {
    return `NLM_SYNC_V1 owner=${record.owner} operation=${record.operationId} artifact=${record.artifactKey} ` +
        `snapshot=${record.snapshotId} generation=${record.generationId} digest=${record.digest} END_NLM_SYNC_V1`;
}

const transportBudget = transportMarker({
    owner: 'a'.repeat(16), operationId: '00000000-0000-4000-8000-000000000000', artifactKey: 'a'.repeat(64),
    snapshotId: 'a'.repeat(64), generationId: 'a'.repeat(64), digest: 'a'.repeat(64),
}) + '\n\n';

function partLabel(number) {
    let label = '';
    while (number > 0) {
        number--;
        label = String.fromCharCode(97 + number % 26) + label;
        number = Math.floor(number / 26);
    }
    return label;
}

function artifactTitle(source, kind, group, index, total) {
    const module = group ? `-${sanitizeSegment(group.replaceAll('/', '-'))}` : '';
    const part = total > 1 ? `-parte-${partLabel(index + 1)}` : '';
    const title = relativePath(`${source}-${kind}${module}${part}.md`);
    if (title.includes('/') || title.includes('%') || /--sync-/i.test(title) || Buffer.byteLength(title) > 240) {
        throw new Error(`Nome público inválido: ${title}`);
    }
    return title;
}

function moduleFor(file, roots) {
    return roots.find((root) => file.startsWith(`${root}/`)) ?? path.posix.dirname(file).replace(/^\.$/, '');
}

function lineLabel(line) {
    return `L${String(line).padStart(6, '0')}`;
}

function renderCode(file, meta, first, last, symbols, fragment) {
    const offsets = fragment ? ` UTF-16 [${fragment.start},${fragment.end})` : '';
    const id = hashIdentity([meta.repo_identity, meta.snapshot_id, file.path, first, last, offsets]);
    const coords = `${lineLabel(first)}–${lineLabel(last)}`;
    const code = fragment ? [fragment.text] : file.lines.slice(first - 1, last);
    const reference = permalink(meta, file.path, first, last);
    const fileSymbols = symbols.filter((symbol) => symbol.line >= first && symbol.line <= last);
    const symbolLine = fileSymbols.length
        ? `Símbolos: ${fileSymbols.map((symbol) => JSON.stringify(symbol.qualified_name ?? symbol.name)).join(', ')}\n`
        : '';
    const longestFence = code.reduce((longest, line) => {
        for (const run of line.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
        return longest;
    }, 2);
    const fence = '`'.repeat(longestFence + 1);
    return {
        id, path: file.path, first, last, ...(fragment ? { original_line: first, start_offset: fragment.start, end_offset: fragment.end } : {}),
        text: `### ${JSON.stringify(file.path)} · ${coords}\n\nEvidência: ${id}\n` +
            `Repositório: ${JSON.stringify(meta.repo_identity)}\nSnapshot: ${meta.snapshot_id}${meta.commit ? ` · commit ${meta.commit}` : ''}\n` +
            `Caminho: ${JSON.stringify(file.path)}\nLinhas originais: ${coords}\n` +
            (fragment ? `Continuação da linha original ${lineLabel(first)} · offsets${offsets}\n` : '') +
            symbolLine + (reference ? `Permalink: ${reference}\n` : '') + '\n' +
            fence + '\n' + code.map((line, i) => `${lineLabel(first + i)} | ${line}\n`).join('') + fence + '\n\n',
    };
}

function* codeBlocks(file, meta, symbols, fits) {
    const boundaries = [...new Set(symbols.flatMap(({ line, end_line }) =>
        end_line === null ? [line - 1] : [line - 1, end_line]))];
    for (let first = 1; first <= file.line_count;) {
        const target = Math.min(first + 119, file.line_count);
        const near = target === file.line_count ? [] : boundaries.filter((end) => end >= first && Math.abs(end - target) <= 15);
        near.sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
        let last = near[0] ?? target;
        let block = renderCode(file, meta, first, last, symbols);
        while (last > first && !fits(block.text)) {
            last = first + Math.floor((last - first) / 2);
            block = renderCode(file, meta, first, last, symbols);
        }
        if (fits(block.text)) {
            yield block;
        } else {
            const line = file.lines[first - 1];
            for (let start = 0; start < line.length;) {
                let low = start + 1;
                let high = line.length;
                let best;
                while (low <= high) {
                    const middle = Math.floor((low + high) / 2);
                    const end = /[\uDC00-\uDFFF]/.test(line[middle] ?? '') ? middle + 1 : middle;
                    const fragment = renderCode(file, meta, first, first, [], { start, end, text: line.slice(start, end) });
                    if (fits(fragment.text)) {
                        best = fragment;
                        low = end + 1;
                    } else {
                        high = middle - 1;
                    }
                }
                if (!best) throw new Error(`O envelope de ${file.path}:${first} excede os limites físicos.`);
                yield best;
                start = best.end_offset;
            }
            if (!line.length) throw new Error(`O envelope de ${file.path}:${first} excede os limites físicos.`);
        }
        first = last + 1;
    }
}

function generateArtifacts({ task, directory, meta, snapshot, selected, graph }) {
    if (task.enableRepomix && selected.size === 0) throw emptyCodeCoverage('A seleção do Repomix está vazia.');
    const artifacts = [];
    const evidence = [];
    const seen = new Set();
    const roots = task.moduleRoots;
    const heading = (kind, group) => `# ${task.sourceName} · ${kind}${group ? ` · ${JSON.stringify(group)}` : ''}\n\n` +
        Object.entries(meta).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('') + '\n' +
        (meta.snapshot_type === 'local' ? 'Bytes locais congelados, sem equivalência comprovada com commit.\n\n' : '') +
        (kind === 'grafo' ? graphLimitations + '\n\n' : '');
    const groupRecords = (records, location) => {
        const groups = new Map();
        for (const record of records) {
            const key = moduleFor(location(record), roots);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(record);
        }
        return [...groups.entries()].sort(([a], [b]) => compare(a, b));
    };
    const limits = (kind) => kind === 'grafo'
        ? [task.limits.dbMaxBytes, task.limits.dbMaxWords]
        : [task.limits.rmMaxBytes, task.limits.rmMaxWords];

    function pack(kind, group, records) {
        const header = heading(kind, group);
        const [maxBytes, maxWords] = limits(kind);
        const envelopeBytes = Buffer.byteLength(transportBudget + header);
        const envelopeWords = countWords(transportBudget + header);
        const availableBytes = maxBytes - envelopeBytes;
        const availableWords = maxWords - envelopeWords;
        const packingWords = Math.min(availableWords, task.targetSourceWords - envelopeWords);
        const fits = (body) => Buffer.byteLength(body) <= availableBytes && countWords(body) <= availableWords;
        const parts = [];
        let part = { entries: [], blocks: [], bytes: 0, words: 0 };
        for (const record of records(fits)) {
            const bytes = Buffer.byteLength(record.text);
            const words = countWords(record.text);
            if (bytes > availableBytes || words > availableWords) {
                throw new Error(`Registro de ${kind} excede os limites físicos em ${group || task.sourceName}.`);
            }
            if (part.entries.length && (part.bytes + bytes > availableBytes || part.words + words > packingWords)) {
                parts.push(part);
                part = { entries: [], blocks: [], bytes: 0, words: 0 };
            }
            part.entries.push(record.text);
            part.bytes += bytes;
            part.words += words;
            if (record.id) part.blocks.push(record);
        }
        if (part.entries.length || !parts.length) parts.push(part);
        for (const [index, { entries, blocks }] of parts.entries()) {
            if (availableBytes < 0 || availableWords < 0) throw new Error(`Cabeçalho de ${kind} excede os limites físicos.`);
            const displayTitle = artifactTitle(task.sourceName, kind, group, index, parts.length);
            const nameKey = displayTitle.normalize('NFC').toLowerCase();
            if (seen.has(nameKey)) throw new Error(`Colisão de nome público: ${displayTitle}`);
            seen.add(nameKey);
            const artifactKey = hashIdentity([kind, group, index]);
            const payload = header + entries.join('');
            fs.writeFileSync(path.join(directory, displayTitle), payload, { flag: 'wx', mode: 0o600 });
            artifacts.push({ artifactKey, displayTitle, localPath: displayTitle, kind, module: group, digest: sha256(payload) });
            for (const { text, ...block } of blocks) evidence.push({ ...block, artifactKey });
        }
    }

    const symbolsByFile = new Map();
    for (const symbol of graph?.symbols ?? []) {
        if (!symbolsByFile.has(symbol.file)) symbolsByFile.set(symbol.file, []);
        if (symbol.line !== null) symbolsByFile.get(symbol.file).push(symbol);
    }
    for (const [group, files] of groupRecords(selected.values(), (file) => file.path)) {
        pack('codigo', group, function* (fits) {
            for (const file of files) {
                yield { text: `Arquivo: ${JSON.stringify(file.path)} · ${file.line_count} linhas · SHA-256 ${file.raw_sha256}\n\n` };
                yield* codeBlocks(file, meta, symbolsByFile.get(file.path) ?? [], fits);
            }
        });
    }
    if (graph) {
        const entries = [
            ...graph.symbols.map((symbol) => ({ file: symbol.file, text: `Símbolo ${JSON.stringify(symbol)}\n\n` })),
            ...graph.relations.map((relation) => ({ file: relation.source.file, text: `Relação ${JSON.stringify(relation)}\n\n` })),
        ];
        const groups = groupRecords(entries, ({ file }) => file);
        if (!groups.length) groups.push(['', [{ text: 'Nenhum símbolo ou relação na cobertura publicável do analisador.\n\n' }]]);
        for (const [group, grouped] of groups) pack('grafo', group, () => grouped);
    }

    const inventory = [...snapshot.inventory.values()].map((entry) => {
        const file = selected.get(entry.path);
        if (file) {
            const { lines, reason, ...details } = file;
            return details;
        }
        return { ...entry, inclusion: 'not_exported', reason: entry.reason ??
            (task.enableRepomix ? 'not_exported_by_repomix' : 'code_disabled'), reasonDetailAvailable: !!entry.reason || !task.enableRepomix };
    });
    const coverage = {
        code: { enabled: task.enableRepomix, included: selected.size, not_exported: inventory.length - selected.size },
        graph: graph?.coverage ?? { enabled: false },
        transformations: 'BOM retirado da apresentação, CRLF exibido como LF, numeração de linhas e continuação explícita.',
    };
    const evidenceByPath = new Map();
    for (const block of evidence) {
        if (!evidenceByPath.has(block.path)) evidenceByPath.set(block.path, []);
        evidenceByPath.get(block.path).push(block);
    }
    pack('indice', '', function* () {
        yield { text: `Cobertura: ${JSON.stringify(coverage)}\n\n` };
        yield { text: 'Copie as coordenadas fornecidas e cite trecho e fonte. Distinga evidência, interpretação e hipótese. ' +
            'Use um snapshot por afirmação. Reconheça cobertura insuficiente. A ausência nas fontes deixa a existência no repositório indeterminada.\n\n' };
        if (graph) yield { text: graphLimitations + '\n\n' };
        for (const artifact of artifacts) yield { text: `Fonte: ${artifact.displayTitle}\n\n` };
        for (const entry of inventory) {
            const detail = entry.inclusion === 'included' ? `incluído, ${entry.line_count} linhas` : entry.reason;
            yield { text: `Arquivo: ${JSON.stringify(entry.path)} · ${detail}\n\n` };
        }
        for (const symbol of graph?.symbols ?? []) {
            const matching = symbol.line === null ? [] : (evidenceByPath.get(symbol.file) ?? [])
                .filter(({ first, last }) => first <= symbol.line && symbol.line <= last);
            const reference = matching.length ? matching[0].id : symbol.reference ?? 'coordenada indisponível';
            yield { text: `Símbolo: ${JSON.stringify(symbol.qualified_name ?? symbol.name)} · ${JSON.stringify(symbol.file)} · ${reference}\n\n` };
        }
    });
    const manifest = { ...meta, coverage, inventory, artifacts, evidence };
    writeJsonAtomic(path.join(directory, MANIFEST), manifest);
    return manifest;
}

function validateCodeCoverage(manifest) {
    const mode = manifest?.coverage_mode;
    if (mode === 'graph_only') return;
    if (mode !== 'code_only' && mode !== 'code_and_graph') throw new Error('Modo de cobertura inválido no manifesto.');
    const code = manifest.coverage?.code;
    const inventory = manifest.inventory;
    if (code?.enabled !== true || !Number.isInteger(code.included) || code.included <= 0 ||
        !Array.isArray(inventory) || code.included !== inventory.filter((entry) => entry?.inclusion === 'included').length ||
        code.not_exported !== inventory.length - code.included ||
        !Array.isArray(manifest.artifacts) || !manifest.artifacts.some((artifact) => artifact?.kind === 'codigo')) {
        throw emptyCodeCoverage('Cobertura de código ausente ou inconsistente no manifesto.');
    }
}

function readManifest(directory) {
    const file = path.join(directory, MANIFEST);
    if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error('Manifesto fora do diretório gerenciado.');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error('Manifesto de artefatos inválido.'); }
    if (manifest.generation_id !== path.basename(directory) || !/^[a-f0-9]{64}$/.test(manifest.snapshot_id)) {
        throw new Error('Identidade do manifesto inválida.');
    }
    validateCodeCoverage(manifest);
    if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.length) throw new Error('Manifesto sem artefatos.');
    const keys = new Set();
    const titles = new Set();
    for (const artifact of manifest.artifacts) {
        const name = relativePath(artifact.localPath);
        const title = name.normalize('NFC').toLowerCase();
        if (name.includes('/') || name !== artifact.displayTitle || !name.endsWith('.md') || titles.has(title) ||
            !/^[a-f0-9]{64}$/.test(artifact.digest) || !/^[a-f0-9]{64}$/.test(artifact.artifactKey) || keys.has(artifact.artifactKey)) {
            throw new Error('Metadados de artefato inválidos no manifesto.');
        }
        titles.add(title);
        keys.add(artifact.artifactKey);
    }
    return manifest;
}

function cleanupArtifacts(territory, keep, warn) {
    for (const entry of fs.readdirSync(territory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === keep || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const directory = path.join(territory, entry.name);
        try {
            const manifest = readManifest(directory);
            for (const { localPath } of manifest.artifacts) fs.rmSync(path.join(directory, localPath), { force: true });
            if (fs.readdirSync(directory).every((name) => name === MANIFEST)) {
                fs.unlinkSync(path.join(directory, MANIFEST));
                fs.rmdirSync(directory);
            }
        } catch (error) {
            warn(`Limpeza local pendente em ${entry.name}: ${error.message}`);
        }
    }
}

module.exports = {
    artifactTitle, cleanupArtifacts, codeBlocks, decodeFile, evidenceProfile, generateArtifacts, generationMetadata, graphLimitations,
    lineLabel, readManifest, selectCode, transportMarker, validateCodeCoverage,
};
