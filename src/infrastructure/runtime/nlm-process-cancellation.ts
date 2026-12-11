import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';

/** Finish cancellation of this command's owned tree before another attempt may start. */
export function watchNlmCancellation(child: ChildProcess, signal: AbortSignal): () => Promise<void> {
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let cancellation = Promise.resolve();
    let closed = false;
    const kill = (kind: NodeJS.Signals) => {
        if (!child.pid || closed) return;
        try {
            // POSIX NLM commands are started in their own process group by the runner.
            if (process.platform !== 'win32') process.kill(-child.pid, kind);
            else child.kill(kind);
        } catch {
            // A process that exits concurrently with cancellation needs no further signal.
            try {
                child.kill(kind);
            } catch {
                // The original command result remains responsible for reporting the failure.
            }
        }
    };
    const cancel = () => {
        if (!child.pid || closed) return;
        if (process.platform === 'win32') {
            // Killing cmd.exe first would orphan its Python/Node child. Terminate the owned tree instead.
            const windows = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
            const pid = child.pid;
            cancellation = new Promise<void>((resolve) => {
                try {
                    execFile(
                        path.join(windows, 'System32', 'taskkill.exe'),
                        ['/PID', String(pid), '/T', '/F'],
                        { windowsHide: true, timeout: 5000 },
                        (error) => {
                            if (error) kill('SIGKILL');
                            resolve();
                        },
                    );
                } catch {
                    kill('SIGKILL');
                    resolve();
                }
            });
        } else {
            kill('SIGTERM');
            escalation = setTimeout(() => kill('SIGKILL'), 1000);
            escalation.unref();
        }
    };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    return async () => {
        signal.removeEventListener('abort', cancel);
        // A launcher can close while a descendant with ignored stdio is still alive.
        // Its owned group must receive the final signal even though no pipes remain open.
        if (signal.aborted && process.platform !== 'win32') kill('SIGKILL');
        if (escalation) clearTimeout(escalation);
        await cancellation;
        closed = true;
    };
}
