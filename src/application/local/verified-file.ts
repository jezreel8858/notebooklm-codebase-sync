import fs from 'node:fs';
import path from 'node:path';
import { relativePath } from '../../domain/paths.ts';
import { hashIdentity } from '../../shared/identity.ts';

export function ensure(ok: unknown): asserts ok {
    if (!ok) throw Error('LOCAL_ARTIFACT_INTEGRITY');
}

function generationDirectory(root: string, territory: string, generation: string): string {
    ensure(/^[a-f0-9]{16}$/.test(territory) && /^[a-f0-9]{64}$/.test(generation));
    let dir = fs.realpathSync.native(root);
    for (const component of ['repos', '.artifacts', territory, generation]) {
        dir = path.join(dir, component);
        ensure(fs.lstatSync(dir).isDirectory());
    }
    ensure(fs.realpathSync.native(dir) === dir);
    return dir;
}

export function verifyGenerationDirectory(root: string, territory: string, generation: string, directory: string) {
    const expected = generationDirectory(root, territory, generation);
    const candidate = path.resolve(directory);
    if (candidate === expected) return;
    // Native realpath expands Windows 8.3 names, but also follows junctions.
    // Reject links in the supplied spelling even if they resolve back into the territory.
    ensure(process.platform === 'win32' && fs.realpathSync.native(candidate) === expected);
    for (let part = candidate; path.dirname(part) !== part; part = path.dirname(part))
        ensure(fs.lstatSync(part).isDirectory());
}

function identity(stat: fs.BigIntStats): string {
    ensure(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER));
    return hashIdentity([stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].map(String));
}

interface Range {
    offset: number;
    size: number;
}
function read(fd: number, length: number, { offset, size }: Range) {
    ensure(
        Number.isSafeInteger(offset) &&
            offset >= 0 &&
            Number.isSafeInteger(size) &&
            size > 0 &&
            offset + size <= length,
    );
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; ) {
        const count = fs.readSync(fd, bytes, i, size - i, offset + i);
        ensure(count > 0);
        i += count;
    }
    return bytes;
}

/** Validate the canonical path and descriptor before use and again before
 * returning any bytes. A file stamp never replaces a digest check. */
export function verifiedFile(
    root: string,
    territory: string,
    generation: string,
    file: string,
    expected?: string,
    ranges: Range[] = [],
) {
    ensure(!relativePath(file).includes('/'));
    const resolve = () => path.join(generationDirectory(root, territory, generation), file);
    const filename = resolve();
    const stamp = identity(fs.lstatSync(filename, { bigint: true }));
    ensure(expected === undefined || expected === stamp);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        ensure(identity(stat) === stamp);
        const length = Number(stat.size);
        // Only pipeline registration can request the entire file.
        const bytes = expected === undefined ? read(fd, length, { offset: 0, size: length }) : Buffer.alloc(0);
        const chunks = ranges.map((range) => {
            ensure(range.size <= 3072);
            return read(fd, length, range);
        });
        ensure(
            identity(fs.fstatSync(fd, { bigint: true })) === stamp &&
                identity(fs.lstatSync(resolve(), { bigint: true })) === stamp,
        );
        return { stamp, bytes, chunks };
    } finally {
        fs.closeSync(fd);
    }
}
