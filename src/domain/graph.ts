export interface GraphSymbol {
    name: string;
    file: string;
    line: number | null;
    kind?: string;
    end_line?: number | null;
    qualified_name?: string | null;
    reference?: string | null;
    scope?: string | null;
    visibility?: string | null;
    exported?: number | null;
    role?: string | null;
    parent?: { name: string; file: string; line: number | null } | null;
    signature?: string;
}

export interface GraphRelation {
    kind: string;
    source: GraphSymbol;
    target: GraphSymbol | null;
    limitation: string | null;
    analyzer_confidence: number | null;
    dynamic: number | null;
    technique: string | null;
    dynamic_kind: string | null;
}

export interface GraphCoverage {
    enabled: boolean;
    integrity?: 'valid';
    analyzer_files?: number;
    published_files?: number;
    symbols?: number;
    relations?: number;
    omitted_nodes?: number;
    omitted_relations?: number;
    invalid_coordinates?: number;
    schema_version?: string | number | null;
}

export interface GraphSnapshot {
    symbols: GraphSymbol[];
    relations: GraphRelation[];
    coverage: GraphCoverage;
}
