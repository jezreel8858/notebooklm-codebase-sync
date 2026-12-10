import assert from 'node:assert/strict';

/** Assert fixture preconditions instead of suppressing unchecked indexed access. */
export function required<T>(value: T | undefined): T {
    assert.notEqual(value, undefined, 'Expected a fixture value to exist.');
    if (value === undefined) throw new Error('Missing fixture value.');
    return value;
}
