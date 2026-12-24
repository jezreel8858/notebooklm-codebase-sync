import fs from 'node:fs';
import path from 'node:path';

/** Remove only a fresh direct child of the task's managed artifact territory. */
export function removeManagedDirectory(directory: string, territory: string): void {
    if (path.dirname(fs.realpathSync(directory)) !== fs.realpathSync(territory)) {
        throw new Error('Diretório de trabalho fora do território gerenciado.');
    }
    fs.rmSync(directory, { recursive: true, force: true });
}
