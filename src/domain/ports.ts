import type { NotebookSource, PublicationState } from './publication.ts';

export interface CommandResult {
    code: number;
    stdout: string;
    stderr?: string;
    failure?: string;
    notStarted?: boolean;
}

/** The NotebookLM adapter only consumes UTF-8 command output. */
export type NlmCommandRunner = (args: string[]) => Promise<CommandResult>;

export interface NotebookClient {
    list(notebook: string): Promise<NotebookSource[]>;
    add(notebook: string, file: string): Promise<string | null>;
    get(id: string): Promise<string>;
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
