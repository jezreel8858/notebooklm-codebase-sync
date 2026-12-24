import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test from 'node:test';
import { WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';
import type { TaskSummary } from '../src/domain/pipeline.ts';
import {
    formatSummaryTotals,
    formatTaskResult,
    formatTerminalLine,
    writeTerminalLine,
} from '../src/presentation/cli/logging.ts';

class Destination extends Writable {
    isTTY = false;

    getColorDepth(env?: NodeJS.ProcessEnv): number {
        return WriteStream.prototype.getColorDepth.call(this, env);
    }

    override _write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        callback();
    }
}

function withColorEnvironment(values: NodeJS.ProcessEnv, action: () => void): void {
    const keys = ['FORCE_COLOR', 'NO_COLOR', 'NODE_DISABLE_COLORS', 'TERM'] as const;
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    try {
        for (const key of keys) delete process.env[key];
        process.env.TERM = 'xterm-256color';
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        action();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

const line = '[10/12/2026 18:00:00] [INFO] [1/2 frontend/soma] [RESULTADO] OK | fontes: 1';

test('terminal rendering keeps plain text intact and detects each destination independently', () => {
    withColorEnvironment({}, () => {
        const pipe = new Destination();
        const terminal = new Destination();
        terminal.isTTY = true;
        const colored = formatTerminalLine(line, 'INFO', terminal);
        assert(colored.includes('\u001b['));
        assert.equal(stripVTControlCharacters(colored), line);
        assert.equal(formatTerminalLine(line, 'INFO', pipe), line);

        const warning = '[10/12/2026 18:00:00] [AVISO] fonte ainda em processamento';
        const stderr = formatTerminalLine(warning, 'AVISO', terminal);
        assert(stderr.includes('\u001b['));
        assert.equal(stripVTControlCharacters(stderr), warning);
        assert.equal(formatTerminalLine(warning, 'AVISO', pipe), warning);
    });
});

test('terminal rendering honors native color opt-outs and explicit forced output', () => {
    const terminal = new Destination();
    terminal.isTTY = true;
    for (const setting of [{ NO_COLOR: '1' }, { NODE_DISABLE_COLORS: '1' }, { FORCE_COLOR: '0' }]) {
        withColorEnvironment(setting, () => assert.equal(formatTerminalLine(line, 'INFO', terminal), line));
    }
    withColorEnvironment({ FORCE_COLOR: '1' }, () => {
        const forced = formatTerminalLine(line, 'INFO', new Destination());
        assert(forced.includes('\u001b['));
        assert.equal(stripVTControlCharacters(forced), line);
    });
});

test('terminal writer preserves stdout and stderr routing when colors are forced', (t) => {
    withColorEnvironment({ FORCE_COLOR: '1' }, () => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const captureOut = t.mock.method(process.stdout, 'write', (chunk: unknown) => {
            stdout.push(String(chunk));
            return true;
        });
        const captureErr = t.mock.method(process.stderr, 'write', (chunk: unknown) => {
            stderr.push(String(chunk));
            return true;
        });
        const warning = '[AVISO] publicação pendente';
        const error = '[ERRO] geração interrompida';
        try {
            writeTerminalLine(line);
            writeTerminalLine(warning, 'AVISO');
            writeTerminalLine(error, 'ERRO');
        } finally {
            captureOut.mock.restore();
            captureErr.mock.restore();
        }
        assert.equal(stripVTControlCharacters(stdout.join('')), `${line}\n`);
        assert.equal(stripVTControlCharacters(stderr.join('')), `${warning}\n${error}\n`);
        assert(stdout.join('').includes('\u001b['));
        assert(stderr.join('').includes('\u001b['));
    });
});

test('result and totals retain task identity and account for unfinished projects', () => {
    const result: TaskSummary = {
        group: 'backend',
        repo: 'ordens',
        branch: 'develop',
        status: 'OK',
        files: 3,
        uploaded: 2,
        removed: 1,
        errors: 0,
        duration: '2s',
    };
    const completion = formatTaskResult(result, 2, 6);
    assert.match(completion, /\[2\/6 backend\/ordens\].*RESULTADO.*OK/);
    assert.match(completion, /fontes: 3.*env: 2.*rem: 1.*err: 0.*2s/);
    assert.equal(stripVTControlCharacters(completion), completion);

    const completed: TaskSummary[] = [
        result,
        { ...result, status: 'PARCIAL', errors: 1 },
        { ...result, status: 'ERRO_GIT', errors: 1 },
        { ...result, repo: 'clientes' },
    ];
    const totals = formatSummaryTotals(completed, 6);
    assert.match(totals, /Projetos processados: 4\/6/);
    assert.match(totals, /OK: 2/);
    assert.match(totals, /PARCIAL: 1/);
    assert.match(totals, /ERRO_GIT: 1/);
    assert.match(totals, /não iniciados: 2/);
    assert.doesNotMatch(formatSummaryTotals(completed, 4), /não iniciados/);
    assert.equal(stripVTControlCharacters(totals), totals);
});
