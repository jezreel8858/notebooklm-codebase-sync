import { DEFAULT_PACKAGING, type Packaging } from './notebook.ts';
import { isRecord } from '../shared/validation.ts';
import type { GraphFormat } from './config.ts';
import type { GraphCoverage, GraphSymbol } from './graph.ts';
import type { IntegrationProjection } from './integration.ts';
import type { InventoryEntry, SnapshotMetadata } from './snapshot.ts';

export type ArtifactSection = 'codigo' | 'grafo' | 'indice' | 'integracoes';
export type CoverageMode = 'code_only' | 'code_and_graph' | 'graph_only';

export const DEFAULT_GRAPH_FORMAT: GraphFormat = 'compact';
export const COMPACT_GRAPH_VERSION = 'compact-v2';

/** The wire version is present only when the generation includes a graph. */
export function isSupportedPackaging(packaging: unknown, coverageMode: unknown): boolean {
    if (!isRecord(packaging) || packaging.policy !== DEFAULT_PACKAGING) return false;
    if (coverageMode === 'code_only') return packaging.graphFormat === undefined;
    return (
        (coverageMode === 'code_and_graph' || coverageMode === 'graph_only') &&
        packaging.graphFormat === COMPACT_GRAPH_VERSION
    );
}

export interface DecodedFile {
    lines: string[];
    encoding: 'utf-8';
    bom: boolean;
    newline: 'mixed' | 'CRLF' | 'LF' | 'none';
    terminal_newline: boolean;
    line_count: number;
    repomixText: string;
}

export interface SelectedFile extends InventoryEntry, Omit<DecodedFile, 'repomixText'> {
    inclusion: 'included';
}

export interface Artifact {
    category?: 'code' | 'context';
    artifactKey: string;
    displayTitle: string;
    localPath: string;
    digest: string;
    kind: ArtifactSection | 'projeto';
    sections?: ArtifactSection[];
    uploadBytes?: number;
    uploadWords?: number;
}

/** A persisted document validates its publication identity; extra schema metadata remains untrusted. */
export interface ManifestArtifact extends Record<string, unknown> {
    artifactKey: string;
    displayTitle: string;
    localPath: string;
    digest: string;
}

export interface ManifestDocument extends Record<string, unknown> {
    generation_id: string;
    snapshot_id: string;
    artifacts: ManifestArtifact[];
}

export interface GeneratedArtifact extends Artifact {
    category: 'code' | 'context';
    kind: 'projeto';
    sections: ArtifactSection[];
    uploadBytes: number;
    uploadWords: number;
}

export interface TransportIdentity {
    owner: string;
    operationId: string;
    artifactKey: string;
    snapshotId: string;
    generationId: string;
    digest: string;
}

export interface GenerationMetadata extends SnapshotMetadata {
    integration_fingerprint?: string;
    artifact_schema_version: 1 | 2;
    naming_policy: 1 | 2;
    producer: string;
    profile: string;
    profile_fingerprint: string;
    tools: Record<string, string>;
    generator: string;
    source: string;
    coverage_mode: CoverageMode;
    packaging: {
        policy: Packaging;
        graphFormat?: typeof COMPACT_GRAPH_VERSION;
        maxBytes: number;
        maxWords: number;
        moduleRoots?: string[];
    };
    generation_id: string;
}

export interface Evidence {
    id: string;
    path: string;
    first: number;
    last: number;
    original_line?: number;
    start_offset?: number;
    end_offset?: number;
    artifactKey: string;
}

export interface ManifestInventoryEntry
    extends Omit<InventoryEntry, 'reason'>, Partial<Omit<DecodedFile, 'repomixText' | 'lines'>> {
    inclusion: 'included' | 'not_exported';
    reason?: string | null;
    reasonDetailAvailable?: boolean;
}

export interface ArtifactCoverage {
    code: { enabled: boolean; included: number; not_exported: number };
    graph: GraphCoverage;
    transformations: string;
}

export interface ArtifactManifest extends GenerationMetadata {
    symbols?: Pick<GraphSymbol, 'name' | 'qualified_name' | 'file'>[];
    integrations?: IntegrationProjection;
    artifacts: Artifact[];
    coverage: ArtifactCoverage;
    inventory: ManifestInventoryEntry[];
    evidence: Evidence[];
}

export interface GeneratedManifest extends ArtifactManifest {
    artifacts: GeneratedArtifact[];
}

export interface GenerationTask {
    packaging?: Packaging;
    graphFormat?: GraphFormat;
    sourceName: string;
    profile: string;
    enableRepomix: boolean;
    enableCodegraph: boolean;
    moduleRoots: string[];
    limits: { rmMaxBytes: number; rmMaxWords: number; dbMaxBytes?: number; dbMaxWords?: number };
}

export interface RepomixProfile extends Record<string, unknown> {
    output?: Record<string, unknown> & {
        git?: Record<string, unknown>;
        patterns?: Array<Record<string, unknown>>;
    };
    input?: Record<string, unknown> & { processors?: unknown };
    security?: Record<string, unknown> & { enableSecurityCheck?: unknown };
}
