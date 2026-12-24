export type TaskStatus =
    | 'OK'
    | 'PULADO'
    | 'PARCIAL'
    | 'LOCAL_OK'
    | 'SIMULADO'
    | 'SEM_ARQUIVOS'
    | 'ERRO_CONFIG'
    | 'ERRO_GIT'
    | 'ERRO_TAREFA';
export interface TaskSummary {
    group: string;
    repo: string;
    branch: string;
    profile?: string;
    status: TaskStatus;
    files: number;
    removed: number;
    uploaded: number;
    errors: number;
    duration: string;
}
export type LogLevel = 'INFO' | 'ERRO' | 'AVISO';
export type Logger = (message: string, level?: LogLevel) => void;
