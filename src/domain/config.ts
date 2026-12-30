import type { NotebookMode, Packaging } from './notebook.ts';
import type { GraphFormat, ProfileConfig } from '../../pipeline.types.ts';
import type { IntegrationSettings } from './integration.ts';
import type { NlmReadPolicy } from './nlm.ts';

export type ToolName = 'git' | 'nlm' | 'codegraph' | 'repomix';
export type { GraphFormat };

export interface CliOptions {
    publicationTarget?: NotebookMode;
    localPackaging?: Packaging;
    adoptLocal?: boolean;
    configPath: string;
    envPath: string;
    force: boolean;
    dryRun: boolean;
    verbose: boolean;
    validateOnly: boolean;
    includeDisabled: boolean;
    skipGit: boolean;
    skipCodegraph: boolean;
    skipRepomix: boolean;
    skipUpload: boolean;
    branchOverride: string | null;
    concurrency: number | null;
    uploadConcurrency: number | null;
    onlyGroups: string[];
    onlyRepos: string[];
    recoverMissingIds?: string[];
    help: boolean;
}

export interface ResolvedLimits {
    dbMaxBytes: number;
    dbMaxWords: number;
    rmMaxBytes: number;
    rmMaxWords: number;
}

export interface ResolvedTask {
    packaging?: Packaging;
    groupId: string;
    groupDescription: string;
    repoSlug: string;
    url: string;
    branch: string;
    profile: string;
    notebookId: string;
    enableCodegraph: boolean;
    graphFormat?: GraphFormat;
    enableRepomix: boolean;
    enableUpload: boolean;
    includeBranchInSourceName: boolean;
    sourcePrefix: string;
    gitAuthFromEnv: boolean;
    gitShallowClone: boolean;
    sourceEncoding?: string;
    repomixMaxOldSpaceMb: number;
    uploadRetries: number;
    uploadRetryDelayMs: number;
    notebookSourceLimit: number;
    moduleRoots: string[];
    integrations: IntegrationSettings;
    limits: ResolvedLimits;
    legacyDirName: string | null;
    localDirName: string;
    sourceName: string;
    stateKey: string;
}

export interface ResolvedRuntime {
    concurrency: number;
    uploadConcurrency: number;
    maxLogFiles: number;
    stateFile: string;
    binaries: Record<ToolName, string>;
    nlm: NlmReadPolicy;
}

export interface ResolvedConfig {
    projectName: string;
    configPath: string;
    baseDir: string;
    defaults: Record<string, unknown>;
    runtime: ResolvedRuntime;
    profiles: Record<string, ProfileConfig>;
}

export interface LoadedPipelineConfig {
    config: ResolvedConfig;
    tasks: ResolvedTask[];
    allTasks: ResolvedTask[];
    warnings: string[];
}
