import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig, ResolvedTask } from '../../domain/config.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { evidenceProfile } from './artifacts.ts';

export interface TaskProfiles {
    codegraph?: Record<string, unknown>;
    repomix?: ReturnType<typeof evidenceProfile>;
}

export function createProfileReader(config: ResolvedConfig): (task: ResolvedTask) => TaskProfiles {
    const configsDir = path.join(config.baseDir, 'configs');
    const resolveProfileFile = (filename: string) => {
        if (path.isAbsolute(filename)) return filename;
        const inConfigs = path.join(configsDir, filename);
        if (fs.existsSync(inConfigs)) return inConfigs;
        const inBase = path.join(config.baseDir, filename);
        if (fs.existsSync(inBase)) return inBase;
        return path.join(projectRoot, 'configs', filename);
    };

    function readProfile(task: ResolvedTask): TaskProfiles {
        const profile = config.profiles[task.profile] || {};
        const data: TaskProfiles = {};
        for (const [tool, enabled] of [
            ['codegraph', task.enableCodegraph],
            ['repomix', task.enableRepomix],
        ] as const) {
            if (!enabled) continue;
            const filename =
                typeof profile[tool] === 'string' && profile[tool].trim() ? resolveProfileFile(profile[tool]) : null;
            try {
                if (!filename || !fs.statSync(filename).isFile()) throw new Error('arquivo ausente');
                const contents: unknown = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
                if (!isRecord(contents)) {
                    throw new Error('esperado um objeto JSON');
                }
                if (tool === 'repomix') data.repomix = evidenceProfile(contents);
                else data.codegraph = contents;
            } catch (err) {
                throw new Error(
                    `Perfil ${task.profile} (${tool}, ${filename || 'caminho ausente'}): ${errorMessage(err)}`,
                    { cause: err },
                );
            }
        }
        return data;
    }

    return readProfile;
}
