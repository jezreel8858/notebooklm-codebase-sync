import type { NotebookSource, PublicationState } from './publication.ts';

export interface CommandResult {
    code: number;
    stdout: string;
    stderr?: string;
    failure?: string;
    notStarted?: boolean;
    /** The pipeline's subprocess deadline expired, independently of the CLI's HTTP timeout. */
    timedOut?: boolean;
    /** User/pipeline cancellation takes precedence over retryable failures. */
    aborted?: boolean;
}

/** The NotebookLM adapter only consumes UTF-8 command output. */
export type NlmCommandRunner = (args: string[], readBudgetMs?: number, mode?: 'probe') => Promise<CommandResult>;

export interface NotebookClient {
    list(notebook: string, readBudgetMs?: number): Promise<NotebookSource[]>;
    add(notebook: string, file: string): Promise<string | null>;
    get(id: string, readBudgetMs?: number): Promise<string>;
    /** An empty, well-formed fulltext response is not proof of deletion. */
    probe(id: string, readBudgetMs: number): Promise<'present' | 'unobservable'>;
    rename(notebook: string, id: string, title: string): Promise<boolean>;
    delete(id: string): Promise<void>;
}

export type StateWriter = (state: PublicationState) => Promise<void>;
export type Transmit = <T>(action: () => Promise<T>) => Promise<T>;
export type Wait = (
    milliseconds: number,
    value?: undefined,
    options?: { signal?: AbortSignal | undefined },
) => Promise<unknown>;
