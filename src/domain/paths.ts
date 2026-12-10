import path from 'node:path';
import type { SnapshotMetadata } from './snapshot.ts';

export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function relativePath(value: unknown): string {
    if (
        typeof value !== 'string' ||
        value
            .split('/')
            .some(
                (segment) =>
                    !segment ||
                    segment === '.' ||
                    segment === '..' ||
                    segment.toLowerCase() === '.git' ||
                    /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(segment) ||
                    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment),
            )
    ) {
        throw new Error(`Caminho relativo incompatível com o snapshot: ${JSON.stringify(value)}`);
    }
    return value;
}

export function repoIdentity(url: string, baseDir: string): string {
    const scp = url.match(/^[^/@\\]+@([^:/\\]+):(.+)$/);
    if (scp) return `ssh://${scp[1]}/${scp[2]!.split(/[?#]/, 1)[0]}`;
    if (!/^[a-z][\w+.-]*:\/\//i.test(url)) return path.resolve(baseDir, url);
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
}

export function permalink(snapshot: SnapshotMetadata, file: string, first: number, last: number): string | null {
    const github = snapshot.repo_identity.match(/^(?:https?|ssh):\/\/github\.com\/([^/]+)\/([^/]+)\/?$/i);
    if (snapshot.snapshot_type !== 'git' || !github) return null;
    const slug = github[2]!.replace(/\.git$/i, '');
    return (
        `https://github.com/${github[1]}/${slug}/blob/${snapshot.commit}/` +
        `${file.split('/').map(encodeURIComponent).join('/')}#L${first}${last === first ? '' : `-L${last}`}`
    );
}
