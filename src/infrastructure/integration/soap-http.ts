import type { HttpCallFact, IntegrationFact, SoapCallFact, SoapSignature } from '../../domain/integration.ts';
import { hashIdentity } from '../../shared/identity.ts';

interface MediaType {
    type: string;
    parameters: Map<string, Array<string | null>>;
    malformed: boolean;
}

function mediaType(value: string): MediaType {
    const segments: string[] = [];
    let current = '';
    let quote = '';
    let escaped = false;
    for (const character of value) {
        if (escaped) escaped = false;
        else if (quote && character === '\\') escaped = true;
        else if (quote && character === quote) quote = '';
        else if (!quote && character === '"') quote = character;
        else if (!quote && character === ';') {
            segments.push(current.trim());
            current = '';
            continue;
        }
        current += character;
    }
    segments.push(current.trim());
    const type = (segments.shift() ?? '').toLowerCase();
    const parameters = new Map<string, Array<string | null>>();
    let malformed = Boolean(quote || escaped || /[\r\n\0]/.test(value));
    for (const segment of segments) {
        const separator = segment.indexOf('=');
        const key = (separator < 0 ? segment : segment.slice(0, separator)).trim().toLowerCase();
        const parameter = separator < 0 ? null : segment.slice(separator + 1).trim();
        if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(key) || parameter === null) malformed = true;
        const previous = parameters.get(key) ?? [];
        if (previous.length) malformed = true;
        parameters.set(key, [...previous, parameter]);
    }
    return { type, parameters, malformed };
}

/** Preserve the literal URI reference; a relative SOAPAction is never resolved against the request URL. */
function actionValue(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const text = value.trim();
    const quote = text[0];
    if (text.startsWith("'") || text.endsWith("'")) return null;
    const unquoted = quote === '"';
    if (unquoted && (text.length < 2 || text.at(-1) !== quote)) return null;
    const action = unquoted ? text.slice(1, -1) : text;
    return /[\s"<>\\\u0000-\u001f\u007f]/.test(action) ? null : action;
}

function soapCall(fact: HttpCallFact): HttpCallFact | SoapCallFact {
    const headers = (fact.constraints?.headers ?? []).map((header) => {
        const separator = header.indexOf('=');
        return {
            name: (separator < 0 ? header : header.slice(0, separator)).trim().toLowerCase(),
            value: separator < 0 ? null : header.slice(separator + 1).trim(),
        };
    });
    const actions = headers.filter(({ name }) => name === 'soapaction');
    const contentTypes = headers.filter(({ name }) => name === 'content-type');
    const types = (
        contentTypes.length ? contentTypes.map(({ value }) => value ?? '') : (fact.constraints?.consumes ?? [])
    ).map(mediaType);
    const soap11 = actions.length > 0 && types.some(({ type }) => type === 'text/xml');
    const soap12 = types.some(({ type, parameters }) => type === 'application/soap+xml' && parameters.has('action'));
    if (!soap11 && !soap12) return fact;

    const unresolved: string[] = [];
    const soapVersion = soap11 === soap12 ? null : soap11 ? '1.1' : '1.2';
    if (!soapVersion) unresolved.push('Versões SOAP conflitantes nos Content-Type declarados.');
    if (types.length !== 1 || contentTypes.length > 1)
        unresolved.push('Content-Type duplicado ou com múltiplos valores possíveis.');
    if (types.some(({ malformed }) => malformed))
        unresolved.push('Parâmetros de Content-Type inválidos ou duplicados.');
    if (actions.length > 1) unresolved.push('SOAPAction duplicado ou conflitante.');
    const soapType = types.find(({ type }) => type === (soapVersion === '1.1' ? 'text/xml' : 'application/soap+xml'));
    const actionParameters = soapType?.parameters.get('action') ?? [];
    let soapAction = actionValue(soapVersion === '1.1' ? actions[0]?.value : actionParameters[0]);
    if (soapAction === null || (soapVersion === '1.2' && actionParameters.length !== 1))
        unresolved.push('Ação SOAP ausente, inválida ou ambígua.');
    if (soapVersion === '1.2' && soapAction !== null && !/^[a-z][a-z\d+.-]*:[^\s]*$/i.test(soapAction))
        unresolved.push('Action SOAP 1.2 deve ser uma URI absoluta.');
    if (soapVersion === '1.2' && actions.some(({ value }) => actionValue(value) !== soapAction))
        unresolved.push('SOAPAction diverge do parâmetro action de SOAP 1.2.');
    if (unresolved.length) soapAction = null;
    if (fact.method !== 'POST') unresolved.push('Binding SOAP HTTP requer um método POST comprovado.');
    if (fact.limitations.length) unresolved.push('A chamada HTTP contém valores ou opções não resolvidos.');
    const signature: SoapSignature = {
        url: fact.url,
        soapAction,
        soapVersion,
        operation: null,
        portType: null,
        payload: null,
        service: null,
        port: null,
    };
    return {
        id: hashIdentity(['soap-http', fact.id, signature]),
        kind: 'soap_call',
        basis: fact.basis,
        ...(fact.symbol ? { symbol: fact.symbol } : {}),
        ...signature,
        targetService: fact.targetService,
        evidence: fact.evidence,
        limitations: [...fact.limitations, ...unresolved.map((reason) => `SOAP_HTTP_UNRESOLVED: ${reason}`)],
    };
}

/** Reclassify explicit SOAP bindings without duplicating a proved call as an unresolved HTTP relation. */
export function extractSoapHttp(facts: IntegrationFact[]): IntegrationFact[] {
    return facts.map((fact) => (fact.kind === 'http_call' ? soapCall(fact) : fact));
}
