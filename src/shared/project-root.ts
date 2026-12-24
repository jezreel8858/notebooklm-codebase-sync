import path from 'node:path';

/** Stable root for CLI defaults, managed binaries and bundled profiles. */
export const projectRoot = path.resolve(import.meta.dirname, '../..');
