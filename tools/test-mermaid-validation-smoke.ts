import assert from 'node:assert/strict';
import test from 'node:test';
import { validateMermaid } from './consultation-mermaid.ts';

test('official offline Mermaid parser accepts a valid sequence and rejects invalid syntax', async () => {
    const [valid, invalid, directives] = await validateMermaid([
        'sequenceDiagram\n    A->>B: request\n    B-->>A: response',
        'sequenceDiagram\n    A->>B: request\n    @@@',
        '%%{init: {"securityLevel":"loose"}}%%\nsequenceDiagram\n    A->>B: request',
    ]);
    assert.deepEqual(valid, { status: 'VALID' });
    assert.deepEqual(invalid, { status: 'REJECTED' });
    assert.deepEqual(directives, { status: 'NOT_CHECKED', reason: 'DIAGRAM_DIRECTIVES' });
});
