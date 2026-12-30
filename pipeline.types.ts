export type EnvPlaceholder = `\${${string}}`;
export type ConfigurableNumber = number | EnvPlaceholder;
export type ConfigurableBoolean = boolean | EnvPlaceholder;
export type ConfigurableString<T extends string = string> = T | EnvPlaceholder;
export type Packaging = 'hybrid';
export type GraphFormat = 'compact';

export interface PipelineBinaryConfig {
    git?: string;
    nlm?: string;
    codegraph?: string;
    repomix?: string;
}

export interface PipelineNlmRuntimeConfig {
    /** Limite de cada tentativa de leitura source list/get, em milissegundos. */
    readTimeoutMs?: ConfigurableNumber;
    /** Total de tentativas de leitura, incluindo a primeira. */
    readMaxAttempts?: ConfigurableNumber;
    /** Atraso inicial entre tentativas de leitura, em milissegundos. */
    readRetryDelayMs?: ConfigurableNumber;
    /** Teto do atraso entre tentativas de leitura, em milissegundos. */
    readRetryMaxDelayMs?: ConfigurableNumber;
    /** Prazo total de uma leitura, incluindo tentativas e esperas, em milissegundos. */
    readTotalTimeoutMs?: ConfigurableNumber;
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
    /** Política de leitura do NotebookLM; operações de escrita não são repetidas por esta política. */
    nlm?: PipelineNlmRuntimeConfig;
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

export interface PipelineIntegrationConfig {
    /** Extrai fatos somente dos arquivos selecionados pelo Repomix. Ativo por padrão. */
    enabled?: ConfigurableBoolean;
    /** Perfil da aplicação analisada; não usa o ambiente do processo da pipeline. */
    environment?: string;
    serviceId?: string;
    /** Bases públicas cujo prefixo é removido antes de comparar com as rotas dos endpoints. */
    httpBaseUrls?: string[];
    /** Valores explícitos não secretos, incluídos na identidade da análise. */
    properties?: Record<string, string>;
    rabbitmq?: { broker?: string | null; virtualHost?: string | null };
}

export interface PipelineDefaultsConfig<TProfile extends string = string> {
    branch?: string;
    notebookId?: string;
    profile?: ConfigurableString<TProfile>;
    enableCodegraph?: ConfigurableBoolean;
    /** Separa fontes de código e contexto. O padrão é hybrid. */
    packaging?: ConfigurableString<Packaging>;
    /** Formato do grafo no Markdown. O padrão é compact. */
    graphFormat?: ConfigurableString<GraphFormat>;
    enableRepomix?: ConfigurableBoolean;
    enableUpload?: ConfigurableBoolean;
    gitAuthFromEnv?: ConfigurableBoolean;
    gitShallowClone?: ConfigurableBoolean;
    includeBranchInSourceName?: ConfigurableBoolean;
    sourcePrefix?: string;
    /** auto, codec fixo ou auto:<codec> para priorizar BOM e UTF-8 antes do codec informado. */
    sourceEncoding?: ConfigurableString;
    repomixMaxOldSpaceMb?: ConfigurableNumber;
    uploadRetries?: ConfigurableNumber;
    uploadRetryDelayMs?: ConfigurableNumber;
    /** @deprecated Campo legado ignorado. Use limits para controlar a divisão. */
    targetSourceWords?: ConfigurableNumber;
    notebookSourceLimit?: ConfigurableNumber;
    /** Raízes para títulos internos de código e referências no índice. */
    moduleRoots?: string[];
    integrations?: PipelineIntegrationConfig;
    limits?: PipelineLimitsConfig;
}

/** Repository overrides inherit the same settings accepted by defaults and groups. */
export interface RepoObjectConfig<TProfile extends string = string> extends PipelineDefaultsConfig<TProfile> {
    /** URL completa ou caminho relativo a baseUrl do grupo. */
    url: string;
    /** Nome logico customizado para o repositorio (padrao: extraido da URL). */
    name?: string;
    enabled?: ConfigurableBoolean;
}

export type RepoEntry<TProfile extends string = string> = string | RepoObjectConfig<TProfile>;

export interface RepoGroupConfig<TProfile extends string = string> extends PipelineDefaultsConfig<TProfile> {
    /** Identificador unico do grupo (usado em logs e no filtro --group). */
    id: string;
    description?: string;
    enabled?: ConfigurableBoolean;
    /** URL base concatenada automaticamente aos repositorios relativos do grupo. */
    baseUrl?: string;
    /** Perfil padrao aplicado aos repositorios deste grupo. */
    defaultProfile?: ConfigurableString<TProfile>;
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

export function defineConfig<TProfile extends string>(config: PipelineConfig<TProfile>): PipelineConfig<TProfile> {
    return config;
}
