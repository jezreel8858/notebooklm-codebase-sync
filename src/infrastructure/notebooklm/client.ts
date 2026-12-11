import type { CommandResult, NlmCommandRunner, NotebookClient } from '../../domain/ports.ts';
import type { NotebookSource } from '../../domain/publication.ts';
import { isRecord } from '../../shared/validation.ts';
import { boundedDiagnostic, createDiagnosticSanitizer } from '../runtime/process-diagnostics.ts';

import { validId, validNotebookTarget } from '../../domain/publication.ts';
export { validId } from '../../domain/publication.ts';

function commandError(message: string, result: CommandResult): Error {
    const detail = result.failure || result.stderr;
    return new Error(detail ? `${message}\n${boundedDiagnostic(detail, createDiagnosticSanitizer())}` : message);
}

export function parseSourcesJson(stdout: string): NotebookSource[] {
    const parsed: unknown = JSON.parse(stdout);
    const list: unknown = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed)
          ? (parsed.sources ?? parsed.data)
          : undefined;
    if (!Array.isArray(list)) throw new Error('Formato de lista de fontes inválido.');
    const seen = new Set<string>();
    return list.map((value: unknown) => {
        const item = isRecord(value) ? value : {};
        const id = item.id ?? item.source_id;
        const title = item.title;
        if (!validId(id) || typeof title !== 'string' || !title.trim() || seen.has(id)) {
            throw new Error('Listagem com ID duplicado ou fonte sem ID/título válido.');
        }
        seen.add(id);
        return { id, title, status: item.status };
    });
}

function requireNotebookTarget(notebook: string): void {
    if (!validNotebookTarget(notebook)) {
        throw new Error('notebookId inválido: informe o ID ou alias do notebook resolvido pela configuração.');
    }
}

export function notebookClient(run: NlmCommandRunner): NotebookClient {
    async function json(args: string[]): Promise<unknown> {
        const result = await run(args);
        if (result.code !== 0) throw commandError(`nlm source ${args[1]} falhou (exit ${result.code}).`, result);
        return JSON.parse(result.stdout) as unknown;
    }
    return {
        async list(notebook, readBudgetMs) {
            requireNotebookTarget(notebook);
            const result = await run(['source', 'list', notebook, '--json'], readBudgetMs);
            if (result.code !== 0) throw commandError(`nlm source list falhou (exit ${result.code}).`, result);
            return parseSourcesJson(result.stdout);
        },
        async add(notebook, file) {
            requireNotebookTarget(notebook);
            const result = await run(['source', 'add', notebook, '--file', file, '--json']);
            if (result.notStarted) return null;
            if (result.code !== 0)
                throw commandError(`nlm source add teve resultado indeterminado (exit ${result.code}).`, result);
            let added: unknown;
            try {
                added = JSON.parse(result.stdout) as unknown;
            } catch {
                /* Creation may already have happened. */
            }
            if (
                !isRecord(added) ||
                added.source_type !== 'file' ||
                !validId(added.source_id) ||
                typeof added.title !== 'string' ||
                !added.title.trim()
            ) {
                throw new Error('JSON de upload inválido. A criação pode ter ocorrido.');
            }
            return added.source_id;
        },
        async get(id) {
            const result = await json(['source', 'get', id, '--json']);
            if (!isRecord(result) || typeof result.content !== 'string' || !result.content.trim()) {
                throw new Error('Conteúdo remoto indisponível.');
            }
            return result.content;
        },
        async rename(notebook, id, title) {
            requireNotebookTarget(notebook);
            const result = await run(['source', 'rename', id, title, '--notebook', notebook]);
            return result.code === 0;
        },
        async delete(id) {
            await run(['source', 'delete', id, '--confirm']);
        },
    };
}
