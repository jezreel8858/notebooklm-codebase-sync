export type EnvPlaceholder = `\${${string}}`;
export type ConfigurableNumber = number | EnvPlaceholder;
export type ConfigurableBoolean = boolean | EnvPlaceholder;
export type ConfigurableString<T extends string = string> = T | EnvPlaceholder;

export interface PipelineBinaryConfig {
    git?: string;
    nlm?: string;
    codegraph?: string;
    repomix?: string;
}

export interface PipelineRuntimeConfig {
    /** Quantidade de repositorios processados simultaneamente no worker pool. */
    concurrency?: ConfigurableNumber;
    /** Limite maximo global de uploads simultaneos (nlm source add). */
    uploadConcurrency?: ConfigurableNumber;
    /** Numero maximo de arquivos .log mantidos na pasta logs/. */
    maxLogFiles?: ConfigurableNumber;
    /** Caminho do arquivo de controle de estado incremental. */
    stateFile?: string;
    /** Caminhos ou nomes dos executaveis externos. */
    binaries?: PipelineBinaryConfig;
}

export interface PipelineLimitsConfig {
    /** Teto em bytes por fonte com grafo, incluindo transporte. */
    dbMaxBytes?: ConfigurableNumber;
    /** Teto em palavras por fonte com grafo, incluindo transporte. */
    dbMaxWords?: ConfigurableNumber;
    /** Teto em bytes por fonte com código, incluindo transporte. */
    rmMaxBytes?: ConfigurableNumber;
    /** Teto em palavras por fonte com código, incluindo transporte. */
    rmMaxWords?: ConfigurableNumber;
}

export interface ProfileConfig {
    /** Nome ou caminho do arquivo de configuracao do Codegraph em configs/. */
    codegraph?: string;
    /** Nome ou caminho do arquivo de configuracao do Repomix em configs/. */
    repomix?: string;
}

export interface PipelineDefaultsConfig<TProfile extends string = string> {
    branch?: string;
    notebookId?: string;
    profile?: ConfigurableString<TProfile>;
    enableCodegraph?: ConfigurableBoolean;
    enableRepomix?: ConfigurableBoolean;
    enableUpload?: ConfigurableBoolean;
    gitAuthFromEnv?: ConfigurableBoolean;
    gitShallowClone?: ConfigurableBoolean;
    includeBranchInSourceName?: ConfigurableBoolean;
    sourcePrefix?: string;
    repomixMaxOldSpaceMb?: ConfigurableNumber;
    uploadRetries?: ConfigurableNumber;
    uploadRetryDelayMs?: ConfigurableNumber;
    /** @deprecated Campo legado ignorado. Use limits para controlar a divisão. */
    targetSourceWords?: ConfigurableNumber;
    notebookSourceLimit?: ConfigurableNumber;
    /** Raízes para títulos internos de código na fonte consolidada. */
    moduleRoots?: string[];
    limits?: PipelineLimitsConfig;
}

export interface RepoObjectConfig<TProfile extends string = string> {
    /** URL completa ou caminho relativo a baseUrl do grupo. */
    url: string;
    /** Nome logico customizado para o repositorio (padrao: extraido da URL). */
    name?: string;
    enabled?: ConfigurableBoolean;
    /** Sobrescreve a branch definida no grupo. */
    branch?: string;
    /** Sobrescreve o perfil definido no grupo. */
    profile?: ConfigurableString<TProfile>;
    /** Sobrescreve o NotebookLM de destino. */
    notebookId?: string;
    enableCodegraph?: ConfigurableBoolean;
    enableRepomix?: ConfigurableBoolean;
    enableUpload?: ConfigurableBoolean;
    includeBranchInSourceName?: ConfigurableBoolean;
    sourcePrefix?: string;
    gitAuthFromEnv?: ConfigurableBoolean;
    gitShallowClone?: ConfigurableBoolean;
    repomixMaxOldSpaceMb?: ConfigurableNumber;
    uploadRetries?: ConfigurableNumber;
    uploadRetryDelayMs?: ConfigurableNumber;
    /** @deprecated Campo legado ignorado. Use limits para controlar a divisão. */
    targetSourceWords?: ConfigurableNumber;
    notebookSourceLimit?: ConfigurableNumber;
    /** Raízes para títulos internos de código na fonte consolidada. */
    moduleRoots?: string[];
    limits?: PipelineLimitsConfig;
}

export type RepoEntry<TProfile extends string = string> = string | RepoObjectConfig<TProfile>;

export interface RepoGroupConfig<TProfile extends string = string> {
    /** Identificador unico do grupo (usado em logs e no filtro --group). */
    id: string;
    description?: string;
    enabled?: ConfigurableBoolean;
    /** Branch padrao para todos os repositorios deste grupo. */
    branch?: string;
    /** NotebookLM padrao para este grupo. */
    notebookId?: string;
    /** URL base concatenada automaticamente aos repositorios relativos do grupo. */
    baseUrl?: string;
    /** Perfil padrao aplicado aos repositorios deste grupo. */
    defaultProfile?: ConfigurableString<TProfile>;
    /** Alias alternativo para defaultProfile. */
    profile?: ConfigurableString<TProfile>;
    enableCodegraph?: ConfigurableBoolean;
    enableRepomix?: ConfigurableBoolean;
    enableUpload?: ConfigurableBoolean;
    includeBranchInSourceName?: ConfigurableBoolean;
    sourcePrefix?: string;
    gitAuthFromEnv?: ConfigurableBoolean;
    gitShallowClone?: ConfigurableBoolean;
    repomixMaxOldSpaceMb?: ConfigurableNumber;
    uploadRetries?: ConfigurableNumber;
    uploadRetryDelayMs?: ConfigurableNumber;
    /** @deprecated Campo legado ignorado. Use limits para controlar a divisão. */
    targetSourceWords?: ConfigurableNumber;
    notebookSourceLimit?: ConfigurableNumber;
    /** Raízes para títulos internos de código na fonte consolidada. */
    moduleRoots?: string[];
    limits?: PipelineLimitsConfig;
    repos: RepoEntry<TProfile>[];
}

export interface PipelineConfig<TProfile extends string = string> {
    projectName?: string;
    baseDir?: string;
    runtime?: PipelineRuntimeConfig;
    defaults?: PipelineDefaultsConfig<NoInfer<TProfile>>;
    profiles: Record<TProfile, ProfileConfig>;
    groups: RepoGroupConfig<NoInfer<TProfile>>[];
}

export function defineConfig<TProfile extends string>(
    config: PipelineConfig<TProfile>
): PipelineConfig<TProfile> {
    return config;
}
