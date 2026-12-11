import fs from 'node:fs';
import path from 'node:path';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { projectRoot } from '../../shared/project-root.ts';

/** Conservatively track producer code, excluding modules dedicated only to publication and diagnostics. */
export function generatorFingerprint(sourceRoot = path.join(projectRoot, 'src')): string {
    const files = fs
        .readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
        .map((entry) => path.relative(sourceRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .filter(
            (file) =>
                !/^(?:application\/publication\/|infrastructure\/notebooklm\/|infrastructure\/persistence\/)/.test(
                    file,
                ) && !['domain/publication.ts', 'domain/nlm.ts', 'presentation/cli/logging.ts'].includes(file),
        )
        .sort();
    return hashIdentity(files.map((file) => [file, sha256(fs.readFileSync(path.join(sourceRoot, file)))]));
}
