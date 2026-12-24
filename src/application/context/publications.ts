import path from 'node:path';
import fs from 'node:fs';
import { readManifest } from '../generation/artifacts.ts';
import { integrationIdentity } from '../integration/reconcile.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { isRecord } from '../../shared/validation.ts';
import type { IntegrationRelation } from '../../domain/integration.ts';
import { matchSignals, type Signals, type ContextProject } from './resolution.ts';

export interface PublishedPart {
    key: string;
    generation: string;
    snapshot: string;
    digest: string;
    title: string;
    artifactKey: unknown;
    group: number;
    category?: 'code' | 'context';
}

function boundedFile(root: string, ...parts: string[]) {
    let dir = root;
    for (const part of parts.slice(0, -1)) {
        dir = path.join(dir, part);
        if (!fs.lstatSync(dir).isDirectory()) throw new Error('Diretório inválido.');
    }
    const file = path.join(dir, parts.at(-1)!);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Arquivo de contexto indisponível.');
    return file;
}

export function discoverProjects(
    root: string,
    notebook: string,
    parts: PublishedPart[],
    state: unknown,
    input: Signals,
) {
    const projects: ContextProject[] = [];
    const gaps = new Set<string>();
    const byProject = new Map<string, PublishedPart[]>();
    for (const part of parts) {
        if (!byProject.has(part.key)) byProject.set(part.key, []);
        byProject.get(part.key)!.push(part);
    }
    const scopes = new Map<string, Map<string, Set<string>>>();
    for (const [key, items] of byProject) {
        const { generation, snapshot } = items[0]!;
        const entry = isRecord(state) ? state[key] : undefined;
        try {
            if (
                !/^[a-f0-9]{64}$/.test(generation) ||
                !isRecord(entry) ||
                entry.notebookId !== notebook ||
                !isRecord(entry.active) ||
                Object.keys(entry.active).length !== items.length
            )
                throw new Error();
            const file = boundedFile(
                root,
                'repos',
                '.artifacts',
                hashIdentity(key).slice(0, 16),
                generation,
                'manifest.json',
            );
            const m = readManifest(path.dirname(file));
            if (
                m.snapshot_id !== snapshot ||
                typeof m.source !== 'string' ||
                m.source.length > 180 ||
                /[\p{Cc}\p{Cf}]/u.test(m.source) ||
                (m.commit !== undefined && (typeof m.commit !== 'string' || !/^[a-f0-9]{40,64}$/.test(m.commit))) ||
                typeof m.repo_identity !== 'string' ||
                (entry.manifestSha256 !== undefined && entry.manifestSha256 !== hashIdentity(m)) ||
                m.artifacts.length !== items.length ||
                !items.every((item) =>
                    m.artifacts.some(
                        (a) =>
                            a.artifactKey === item.artifactKey &&
                            a.digest === item.digest &&
                            a.displayTitle === item.title &&
                            (!item.category || item.category === a.category),
                    ),
                )
            )
                throw new Error();
            let environment: string | null = null;
            const missing: string[] = [];
            if (!entry.manifestSha256) missing.push('legacy_manifest');
            if (!isRecord(m.coverage) || !isRecord(m.coverage.code) || m.coverage.code.not_exported)
                missing.push('partial_inventory');
            if (m.coverage_mode === 'graph_only') missing.push('no_code');
            if (!Array.isArray(m.symbols)) missing.push('no_symbol_index');
            if (isRecord(m.integrations)) {
                const { fingerprint, ...projection } = m.integrations;
                if (
                    projection.projectKey !== key ||
                    typeof projection.environment !== 'string' ||
                    projection.environment.length > 80 ||
                    !Array.isArray(projection.relations) ||
                    m.integration_fingerprint !== fingerprint ||
                    integrationIdentity(projection) !== fingerprint
                )
                    throw new Error();
                environment = projection.environment;
                if (!scopes.has(environment)) scopes.set(environment, new Map());
                scopes
                    .get(environment)!
                    .set(key, new Set(projection.relations.filter(isRecord).map((r) => String(r.id))));
                if (Array.isArray(projection.filesUnsupported) && projection.filesUnsupported.length)
                    missing.push('unsupported_files');
            } else missing.push('no_integration_projection');
            projects.push({
                key,
                name: m.source,
                repository: m.repo_identity,
                notebook,
                environment,
                snapshot,
                generation,
                ...(typeof m.commit === 'string' && { commit: m.commit }),
                matches: matchSignals(input, m),
                gaps: missing,
                groups: [
                    ...new Map(
                        items.map((p) => [p.group, { number: p.group, ...(p.category && { category: p.category }) }]),
                    ).values(),
                ],
            });
        } catch {
            gaps.add('manifest_unavailable_or_divergent');
        }
    }
    return { projects, scopes, gaps };
}

// Each environment is read once. A partial receipt may still attest individual endpoints.
export function publishedRelations(
    root: string,
    notebook: string,
    discovery: ReturnType<typeof discoverProjects>,
    input: Signals,
) {
    const { projects, scopes, gaps } = discovery;
    const relations: IntegrationRelation[] = [];
    if (input.intent === 'visual') return relations;
    const byKey = new Map(projects.map((p) => [p.key, p]));
    for (const [environment, keys] of scopes) {
        if (input.environment && input.environment !== environment) continue;
        if (!projects.some((p) => keys.has(p.key) && p.matches.length)) continue;
        try {
            const scope = hashIdentity([notebook, environment]).slice(0, 20);
            const read = (name: string): unknown =>
                JSON.parse(fs.readFileSync(boundedFile(root, 'repos', '.integrations', scope, name), 'utf8'));
            const catalog = read('catalog.json'),
                publication = read('publication.json');
            if (
                !isRecord(catalog) ||
                !isRecord(publication) ||
                catalog.notebookId !== notebook ||
                catalog.environment !== environment ||
                !Array.isArray(catalog.relations) ||
                !Array.isArray(publication.projects) ||
                publication.fingerprint !== catalog.fingerprint
            )
                throw new Error();
            const { fingerprint, ...body } = catalog;
            if (fingerprint !== integrationIdentity(body)) throw new Error();
            if (publication.complete !== true) gaps.add('partial_publication');
            const confirmed = new Set<string>();
            for (const record of publication.projects) {
                if (!isRecord(record) || record.confirmed !== true) continue;
                const project = typeof record.projectKey === 'string' ? byKey.get(record.projectKey) : undefined;
                if (
                    project &&
                    project.generation === record.generationId &&
                    project.snapshot === record.snapshotId &&
                    project.environment === environment
                )
                    confirmed.add(project.key);
            }
            for (const r of catalog.relations) {
                if (
                    !isRecord(r) ||
                    !isRecord(r.source) ||
                    !Array.isArray(r.targets) ||
                    !Array.isArray(r.evidence) ||
                    typeof r.id !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(r.id) ||
                    !['resolved', 'ambiguous', 'unresolved', 'unsupported'].includes(String(r.resolution)) ||
                    !['http', 'soap', 'amqp'].includes(String(r.protocol))
                )
                    throw new Error();
                const { id, ...relationBody } = r;
                if (integrationIdentity(relationBody) !== id) throw new Error();
                const refs = [r.source, ...r.targets];
                if (
                    !refs.every(
                        (ref) =>
                            isRecord(ref) &&
                            typeof ref.projectKey === 'string' &&
                            confirmed.has(ref.projectKey) &&
                            keys.get(ref.projectKey)?.has(String(r.id)),
                    )
                ) {
                    gaps.add('dependency_unavailable');
                    continue;
                }
                relations.push(r as unknown as IntegrationRelation);
            }
        } catch {
            gaps.add('integration_catalog_unavailable');
        }
    }
    return relations;
}
