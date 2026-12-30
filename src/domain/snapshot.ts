export interface InventoryEntry {
    path: string;
    mode?: string;
    git_blob?: string;
    git_object?: string;
    raw_sha256?: string;
    reason: string | null;
}

export interface SnapshotMetadata {
    repo_identity: string;
    branch: string;
    snapshot_type: 'git' | 'local';
    snapshot_id: string;
    commit?: string;
    tree?: string;
}

export interface SourceProjection {
    encoding: string;
    utf8Sha256: string;
}

export interface Snapshot {
    root: string;
    meta: SnapshotMetadata;
    inventory: Map<string, InventoryEntry>;
    /** Only changed files and undecodable entries. Raw identity stays in the inventory. */
    projections?: ReadonlyMap<string, SourceProjection | null>;
}

export interface SnapshotTask {
    sourceEncoding?: string;
    url: string;
    branch: string;
}
