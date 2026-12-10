import { isRecord } from '../../shared/validation.ts';
import type { IntegrationSettings } from '../../domain/integration.ts';

const secretKey = /password|passwd|secret|token|credential|private.?key|authorization|cookie|username/i;
const allowed = new Set(['enabled', 'environment', 'serviceId', 'httpBaseUrls', 'properties', 'rabbitmq']);

function text(value: unknown, location: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\x00-\x1f]/.test(value)) {
        throw new Error(`${location} deve ser uma string não vazia sem controles.`);
    }
    return value.trim();
}

/** Merge scoped non-secret integration settings without inferring deployment identity. */
export function integrationSettings(serviceId: string, scopes: unknown[]): IntegrationSettings {
    const result: IntegrationSettings = {
        enabled: true,
        environment: 'default',
        serviceId,
        httpBaseUrls: [],
        properties: {},
        rabbitmq: { broker: null, virtualHost: null },
    };
    for (const scope of scopes) {
        if (scope === undefined || scope === null) continue;
        if (!isRecord(scope)) throw new Error('integrations deve ser um objeto.');
        for (const key of Object.keys(scope)) {
            if (!allowed.has(key)) throw new Error(`Campo integrations.${key} desconhecido.`);
        }
        if (scope.enabled !== undefined) {
            if (typeof scope.enabled === 'boolean') result.enabled = scope.enabled;
            else if (scope.enabled === 'true' || scope.enabled === 'false') result.enabled = scope.enabled === 'true';
            else throw new Error('integrations.enabled deve ser booleano.');
        }
        if (scope.environment !== undefined) {
            result.environment = text(scope.environment, 'integrations.environment');
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(result.environment)) {
                throw new Error('integrations.environment deve identificar um único perfil.');
            }
        }
        if (scope.serviceId !== undefined) result.serviceId = text(scope.serviceId, 'integrations.serviceId');
        if (scope.httpBaseUrls !== undefined) {
            if (!Array.isArray(scope.httpBaseUrls)) throw new Error('integrations.httpBaseUrls deve ser uma lista.');
            result.httpBaseUrls = [
                ...new Set(
                    scope.httpBaseUrls.map((raw: unknown) => {
                        const value = text(raw, 'integrations.httpBaseUrls');
                        let url: URL;
                        try {
                            url = new URL(value);
                        } catch {
                            throw new Error('Base HTTP inválida em integrations.httpBaseUrls.');
                        }
                        if (
                            !['http:', 'https:'].includes(url.protocol) ||
                            url.username ||
                            url.password ||
                            url.search ||
                            url.hash
                        ) {
                            throw new Error('Bases HTTP devem usar HTTP(S), sem credenciais, query ou fragmento.');
                        }
                        return url.href.replace(/\/+$/, '');
                    }),
                ),
            ].sort();
        }
        if (scope.properties !== undefined) {
            if (!isRecord(scope.properties)) throw new Error('integrations.properties deve ser um objeto.');
            for (const [key, value] of Object.entries(scope.properties)) {
                if (secretKey.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) {
                    throw new Error('integrations.properties aceita somente chaves não secretas e seguras.');
                }
                if (typeof value !== 'string' || /[\x00-\x1f]/.test(value) || value.length > 4096) {
                    throw new Error(`integrations.properties.${key} deve ser uma string simples.`);
                }
                if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value)) {
                    throw new Error('integrations.properties não aceita credenciais em URLs.');
                }
                result.properties[key] = value;
            }
        }
        if (scope.rabbitmq !== undefined) {
            if (!isRecord(scope.rabbitmq)) throw new Error('integrations.rabbitmq deve ser um objeto.');
            for (const key of Object.keys(scope.rabbitmq)) {
                if (key !== 'broker' && key !== 'virtualHost')
                    throw new Error(`Campo integrations.rabbitmq.${key} desconhecido.`);
            }
            for (const key of ['broker', 'virtualHost'] as const) {
                const value = scope.rabbitmq[key];
                if (value === undefined) continue;
                result.rabbitmq[key] = value === null ? null : text(value, `integrations.rabbitmq.${key}`);
                if (typeof value === 'string' && /:\/\/[^/]*@/.test(value)) {
                    throw new Error('A identidade do broker não pode conter credenciais.');
                }
            }
        }
    }
    result.properties = Object.fromEntries(Object.entries(result.properties).sort(([a], [b]) => a.localeCompare(b)));
    return result;
}
