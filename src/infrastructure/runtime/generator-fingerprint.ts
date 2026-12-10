import fs from 'node:fs';
import path from 'node:path';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { projectRoot } from '../../shared/project-root.ts';

/** Track every operational module; source refactors deliberately invalidate stale generations. */
export function generatorFingerprint(): string {
    const sourceRoot = path.join(projectRoot, 'src');
    const files = fs
        .readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
        .map((entry) => path.relative(sourceRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
    return hashIdentity(files.map((file) => [file, sha256(fs.readFileSync(path.join(sourceRoot, file)))]));
}
