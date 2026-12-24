import type { IntegrationInput, IntegrationProjectFacts } from '../../domain/integration.ts';
import { extractConfiguration } from '../../infrastructure/integration/configuration.ts';
import { extractTypeScript } from '../../infrastructure/integration/typescript.ts';
import { extractJava } from '../../infrastructure/integration/java.ts';
import { extractContracts } from '../../infrastructure/integration/contracts.ts';
import { extractWsdl } from '../../infrastructure/integration/soap-wsdl.ts';
import { extractSoapHttp } from '../../infrastructure/integration/soap-http.ts';
import { validateIntegrationEvidence } from './validate.ts';
import { compare } from '../../domain/paths.ts';

/** Analyze only the immutable, security-checked selection; never run target application code. */
export function collectIntegrationFacts(input: IntegrationInput): IntegrationProjectFacts {
    const configuration = extractConfiguration(input);
    const results = [
        extractTypeScript(input, configuration),
        extractJava(input, configuration),
        extractContracts(input, configuration),
        extractWsdl(input, configuration),
    ];
    const byContent = (a: unknown, b: unknown) => compare(JSON.stringify(a), JSON.stringify(b));
    const facts: IntegrationProjectFacts = {
        projectKey: input.projectKey,
        sourceName: input.sourceName,
        notebookId: input.notebookId,
        settings: input.settings,
        snapshot: input.snapshot.meta,
        facts: extractSoapHttp(results.flatMap((result) => result.facts)).sort(byContent),
        diagnostics: [...configuration.diagnostics, ...results.flatMap((result) => result.diagnostics)].sort(byContent),
        filesAnalyzed: [...new Set(results.flatMap((result) => result.filesAnalyzed))].sort(compare),
        filesUnsupported: [...new Set(results.flatMap((result) => result.filesUnsupported))].sort(compare),
    };
    validateIntegrationEvidence([input], [facts]);
    return facts;
}
