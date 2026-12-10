import { defineConfig } from './pipeline.types.ts';

type ExampleProfile = 'springboot' | 'ejb' | 'angular';

export default defineConfig<ExampleProfile>({
    projectName: '${PROJECT_NAME:-generic-rag-pipeline}',
    baseDir: '${PIPELINE_BASE_DIR:-.}',
    runtime: {
        concurrency: '${PIPELINE_CONCURRENCY:-2}',
        uploadConcurrency: '${UPLOAD_CONCURRENCY:-3}',
        maxLogFiles: '${PIPELINE_MAX_LOGS:-30}',
        stateFile: '.pipeline-state.json',
        binaries: {
            git: '${GIT_BIN:-git}',
            nlm: '${NLM_BIN:-nlm}',
            codegraph: '${CODEGRAPH_BIN:-codegraph}',
            repomix: '${REPOMIX_BIN:-repomix}',
        },
    },
    defaults: {
        branch: '${DEFAULT_BRANCH:-develop}',
        notebookId: '${NOTEBOOK_ID}',
        profile: 'springboot',
        enableCodegraph: true,
        enableRepomix: true,
        enableUpload: true,
        gitAuthFromEnv: true,
        gitShallowClone: false,
        includeBranchInSourceName: false,
        sourcePrefix: '',
        repomixMaxOldSpaceMb: '${REPOMIX_MAX_OLD_SPACE_MB:-4096}',
        uploadRetries: '${UPLOAD_RETRIES:-2}',
        uploadRetryDelayMs: '${UPLOAD_RETRY_DELAY_MS:-3000}',
        // Sobrescreva por grupo ou repositório conforme a estrutura das fontes.
        moduleRoots: [], // Títulos internos de código na fonte consolidada.
        notebookSourceLimit: 50,
        // Relações entram no mesmo Markdown; não criam uma fonte por protocolo.
        integrations: {
            enabled: true,
            environment: 'default', // Selecione um perfil explícito, ex.: 'homolog'.
            // Configure broker/vhost nos grupos pertinentes se não estiverem nas fontes.
            // rabbitmq: { broker: 'broker-homolog', virtualHost: '/soma' },
        },
        // A fonte inteira é dividida só ao exceder um destes limites.
        // Com código e grafo, vale o menor teto de cada unidade.
        limits: {
            dbMaxBytes: '${SAFE_MAX_BYTES:-190000000}',
            dbMaxWords: '${SAFE_MAX_WORDS:-490000}',
            rmMaxBytes: '${SAFE_MAX_BYTES:-190000000}',
            rmMaxWords: '${SAFE_MAX_WORDS:-490000}',
        },
    },
    profiles: {
        springboot: {
            codegraph: '.codegraphrc-backend-springboot.json',
            repomix: 'repomix-backend-springboot.config.json',
        },
        ejb: {
            codegraph: '.codegraphrc-backend-ejb.json',
            repomix: 'repomix-backend-ejb.config.json',
        },
        angular: {
            codegraph: '.codegraphrc-front-angular.json',
            repomix: 'repomix-front-angular.config.json',
        },
    },
    groups: [
        {
            id: 'frontend',
            description: 'Aplicacoes front-end na mesma branch',
            enabled: true,
            branch: '${DEFAULT_BRANCH:-develop}',
            notebookId: '${NOTEBOOK_ID}',
            baseUrl: '${GIT_BASE_URL}',
            defaultProfile: 'angular',
            sourcePrefix: 'frontend-',
            repos: ['angular-app-ui.git'],
        },
        {
            id: 'backend',
            description: 'Microsservicos agrupados com suporte a override de branch individual',
            enabled: true,
            branch: '${DEFAULT_BRANCH:-develop}',
            notebookId: '${NOTEBOOK_ID}',
            baseUrl: '${GIT_BASE_URL}',
            defaultProfile: 'springboot',
            sourcePrefix: 'backend-',
            repos: [
                'sboot-servico-a.git',
                {
                    url: 'sboot-servico-b.git',
                    branch: 'release/1.0',
                    includeBranchInSourceName: true,
                    moduleRoots: ['src/main/java', 'src/main/resources'],
                    // Ajuste às identidades reais; valores ilustrativos não são descobertos na rede.
                    // integrations: {
                    //     serviceId: 'servico-b',
                    //     httpBaseUrls: ['https://api.example.invalid/servico-b'],
                    //     properties: { 'services.a.url': 'https://api.example.invalid/servico-a' },
                    // },
                },
            ],
        },
    ],
});
