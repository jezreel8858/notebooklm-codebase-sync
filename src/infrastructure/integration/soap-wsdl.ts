import { DOMParser } from '@xmldom/xmldom';
import type { Element, Node } from '@xmldom/xmldom';
import type {
    IntegrationConfiguration,
    IntegrationEvidence,
    IntegrationExtraction,
    IntegrationInput,
    SoapEndpointFact,
    SoapQName,
    SoapVersion,
} from '../../domain/integration.ts';
import { compare } from '../../domain/paths.ts';
import { factId, resolvePlaceholders, sourceEvidence, sourceEvidenceAt, sourceText, uniqueEvidence } from './source.ts';

const wsdlNamespace = 'http://schemas.xmlsoap.org/wsdl/';
const wsdl2Namespace = 'http://www.w3.org/ns/wsdl';
const xmlnsNamespace = 'http://www.w3.org/2000/xmlns/';
const schemaNamespace = 'http://www.w3.org/2001/XMLSchema';
const soapNamespaces = new Map<string, SoapVersion>([
    ['http://schemas.xmlsoap.org/wsdl/soap/', '1.1'],
    ['http://schemas.xmlsoap.org/wsdl/soap12/', '1.2'],
]);
const httpTransport = 'http://schemas.xmlsoap.org/soap/http';
const localNamePattern = /^[\p{L}_][\p{L}\p{N}\p{M}_.\-\u00b7\u203f-\u2040]*$/u;

function children(element: Element, namespace?: string, localName?: string): Element[] {
    const result: Element[] = [];
    for (let node = element.firstChild; node; node = node.nextSibling) {
        if (
            node.nodeType === 1 &&
            (namespace === undefined || node.namespaceURI === namespace) &&
            (localName === undefined || node.localName === localName)
        )
            result.push(node as Element);
    }
    return result;
}

const attribute = (element: Element, name: string): string | null => element.getAttributeNS(null, name);

/** Read selected WSDL declarations only. The XML parser has no entity resolver or network access. */
export function extractWsdl(input: IntegrationInput, configuration: IntegrationConfiguration): IntegrationExtraction {
    const result: IntegrationExtraction = { facts: [], diagnostics: [], filesAnalyzed: [], filesUnsupported: [] };
    for (const [filePath, file] of [...input.selected].sort(([left], [right]) => compare(left, right))) {
        if (!/\.(?:wsdl|xml)$/i.test(filePath) || !file.lines.length) continue;
        const text = sourceText(file);
        const intendedWsdl = /\.wsdl$/i.test(filePath) || text.includes(wsdlNamespace) || text.includes(wsdl2Namespace);
        const starts = [0];
        for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1);
        const proofs = new WeakMap<Element, IntegrationEvidence>();
        const proof = (element: Element): IntegrationEvidence => {
            const cached = proofs.get(element);
            if (cached) return cached;
            const start = (starts[(element.lineNumber ?? 0) - 1] ?? -1) + (element.columnNumber ?? 0) - 1;
            if (start < 0 || text[start] !== '<') throw new Error('Coordenadas XML indisponíveis.');
            // Locate the end of this already-parsed opening tag, preserving multiline attributes.
            let quote = '';
            let end = start + 1;
            for (; end < text.length; end++) {
                const character = text[end];
                if (quote) {
                    if (character === quote) quote = '';
                } else if (character === '"' || character === "'") quote = character;
                else if (character === '>') break;
            }
            if (end === text.length) throw new Error('Coordenadas XML incompletas.');
            const evidence = sourceEvidenceAt(input, filePath, start, end + 1, 'contract');
            proofs.set(element, evidence);
            return evidence;
        };
        const seenDiagnostics = new Set<string>();
        const diagnostic = (code: string, message: string, element?: Element): void => {
            const identity = JSON.stringify([code, element?.lineNumber, element?.columnNumber]);
            if (seenDiagnostics.has(identity)) return;
            seenDiagnostics.add(identity);
            result.diagnostics.push({
                code,
                message,
                path: filePath,
                evidence: [element ? proof(element) : sourceEvidence(input, filePath, 1, 1, 'contract')],
            });
            result.filesUnsupported.push(filePath);
        };
        try {
            const document = new DOMParser({
                locator: true,
                // sourceText already normalizes physical CRLF; do not turn Unicode text into extra source lines.
                normalizeLineEndings: (value) => value,
                onError: () => {
                    throw new Error('XML malformado ou não suportado.');
                },
            }).parseFromString(text, 'application/xml');
            const root = document.documentElement;
            if (!root) throw new Error('Raiz XML ausente.');
            if (root.namespaceURI === wsdl2Namespace) {
                diagnostic('WSDL_VERSION_UNSUPPORTED', 'WSDL 2.0 não foi convertido implicitamente em WSDL 1.1.', root);
                continue;
            }
            if (root.namespaceURI !== wsdlNamespace || root.localName !== 'definitions') {
                if (intendedWsdl)
                    diagnostic('WSDL_VERSION_UNSUPPORTED', 'Esperado definitions no namespace de WSDL 1.1.', root);
                continue;
            }
            result.filesAnalyzed.push(filePath);
            if (document.doctype) {
                diagnostic(
                    'WSDL_DTD_UNSUPPORTED',
                    'WSDL com DTD não é analisado; nenhuma entidade externa foi acessada.',
                    root,
                );
                continue;
            }
            const targetNamespace = attribute(root, 'targetNamespace') ?? '';
            const declarations = children(root, wsdlNamespace);
            const named = (localName: string, name: SoapQName, owner: Element): Element | null => {
                const matches = declarations.filter(
                    (element) =>
                        element.localName === localName &&
                        name.namespace === targetNamespace &&
                        attribute(element, 'name') === name.localName,
                );
                if (matches.length === 1) return matches[0]!;
                diagnostic(
                    'WSDL_REFERENCE_UNRESOLVED',
                    'Declaração ausente, importada ou ambígua; referências externas não são carregadas.',
                    owner,
                );
                return null;
            };
            const qname = (element: Element, name: string, evidence: IntegrationEvidence[]): SoapQName | null => {
                const raw = attribute(element, name)?.trim();
                const parts = raw?.split(':') ?? [];
                if (!parts.length || parts.length > 2 || parts.some((part) => !localNamePattern.test(part))) {
                    diagnostic('WSDL_QNAME_UNRESOLVED', 'QName ausente ou não suportado na declaração WSDL.', element);
                    return null;
                }
                const prefix = parts.length === 2 ? parts[0]! : null;
                const namespace = element.lookupNamespaceURI(prefix);
                if (prefix !== null && namespace === null) {
                    diagnostic('WSDL_QNAME_UNRESOLVED', 'Prefixo de QName sem namespace declarado.', element);
                    return null;
                }
                evidence.push(proof(element));
                let ancestor: Node | null = element;
                while (ancestor?.nodeType === 1) {
                    const owner = ancestor as Element;
                    if (owner.hasAttributeNS(xmlnsNamespace, prefix ?? 'xmlns')) {
                        evidence.push(proof(owner));
                        break;
                    }
                    ancestor = owner.parentNode;
                }
                return { namespace: namespace ?? '', localName: parts.at(-1)! };
            };
            const pending = [root];
            while (pending.length) {
                const element = pending.pop()!;
                if (
                    (element.namespaceURI === wsdlNamespace && element.localName === 'import') ||
                    (element.namespaceURI === schemaNamespace &&
                        ['import', 'include', 'redefine'].includes(element.localName ?? ''))
                )
                    diagnostic(
                        'WSDL_IMPORT_UNRESOLVED',
                        'Importação declarada não foi carregada; somente referências deste documento são resolvidas.',
                        element,
                    );
                pending.push(...children(element));
            }
            for (const service of declarations.filter((element) => element.localName === 'service')) {
                const serviceName = attribute(service, 'name');
                if (
                    !serviceName ||
                    !localNamePattern.test(serviceName) ||
                    declarations.filter(
                        (element) => element.localName === 'service' && attribute(element, 'name') === serviceName,
                    ).length !== 1
                ) {
                    diagnostic('WSDL_SERVICE_UNRESOLVED', 'Serviço WSDL sem nome local único e válido.', service);
                    continue;
                }
                const ports = children(service, wsdlNamespace, 'port');
                for (const port of ports) {
                    const evidence = [proof(root), proof(service), proof(port)];
                    const portName = attribute(port, 'name');
                    const bindingName = qname(port, 'binding', evidence);
                    if (
                        !portName ||
                        !localNamePattern.test(portName) ||
                        ports.filter((item) => attribute(item, 'name') === portName).length !== 1
                    ) {
                        diagnostic('WSDL_PORT_UNRESOLVED', 'Porta WSDL sem identidade única e válida.', port);
                        continue;
                    }
                    const binding = bindingName && named('binding', bindingName, port);
                    if (!binding) continue;
                    const soapBindings = children(binding).filter(
                        (element) => element.localName === 'binding' && soapNamespaces.has(element.namespaceURI ?? ''),
                    );
                    if (soapBindings.length !== 1) {
                        diagnostic(
                            'WSDL_BINDING_UNSUPPORTED',
                            'Binding deve declarar uma única versão SOAP 1.1 ou SOAP 1.2.',
                            binding,
                        );
                        continue;
                    }
                    const soapBinding = soapBindings[0]!;
                    const soapNamespace = soapBinding.namespaceURI!;
                    if (attribute(soapBinding, 'transport')?.trim() !== httpTransport) {
                        diagnostic(
                            'WSDL_TRANSPORT_UNSUPPORTED',
                            'Somente bindings SOAP sobre HTTP são extraídos.',
                            soapBinding,
                        );
                        continue;
                    }
                    const addresses = children(port).filter(
                        (element) => element.localName === 'address' && soapNamespaces.has(element.namespaceURI ?? ''),
                    );
                    if (addresses.length !== 1 || addresses[0]!.namespaceURI !== soapNamespace) {
                        diagnostic(
                            'WSDL_ADDRESS_UNRESOLVED',
                            'Endereço SOAP ausente, ambíguo ou incompatível com o binding.',
                            port,
                        );
                        continue;
                    }
                    const address = addresses[0]!;
                    const location = attribute(address, 'location');
                    const resolved = location === null ? null : resolvePlaceholders(location, configuration);
                    let url: string | null = resolved?.value ?? null;
                    try {
                        const parsed = new URL(url ?? '');
                        if (
                            !['http:', 'https:'].includes(parsed.protocol) ||
                            parsed.username ||
                            parsed.password ||
                            parsed.hash
                        )
                            url = null;
                    } catch {
                        url = null;
                    }
                    if (url === null)
                        diagnostic(
                            'WSDL_ADDRESS_UNRESOLVED',
                            'Endereço SOAP não é uma URL HTTP absoluta sem credenciais e fragmento.',
                            address,
                        );
                    evidence.push(proof(binding), proof(soapBinding), proof(address), ...(resolved?.evidence ?? []));
                    const portTypeName = qname(binding, 'type', evidence);
                    const portType = portTypeName && named('portType', portTypeName, binding);
                    if (!portType || !portTypeName) continue;
                    evidence.push(proof(portType));
                    const bindingOperations = children(binding, wsdlNamespace, 'operation');
                    for (const operation of bindingOperations) {
                        const name = attribute(operation, 'name');
                        const abstractOperations = children(portType, wsdlNamespace, 'operation').filter(
                            (item) => attribute(item, 'name') === name,
                        );
                        if (
                            !name ||
                            !localNamePattern.test(name) ||
                            abstractOperations.length !== 1 ||
                            bindingOperations.filter((item) => attribute(item, 'name') === name).length !== 1
                        ) {
                            diagnostic(
                                'WSDL_OPERATION_UNRESOLVED',
                                'Operação ausente, sobrecarregada ou ambígua; nenhuma alternativa foi escolhida.',
                                operation,
                            );
                            continue;
                        }
                        const abstractOperation = abstractOperations[0]!;
                        const inputNodes = children(abstractOperation, wsdlNamespace, 'input');
                        const messages = children(abstractOperation, wsdlNamespace).filter((element) =>
                            ['input', 'output'].includes(element.localName ?? ''),
                        );
                        if (inputNodes.length !== 1 || messages[0]?.localName !== 'input') {
                            diagnostic(
                                'WSDL_OPERATION_UNSUPPORTED',
                                'Somente operações iniciadas por uma mensagem input são tratadas como endpoints de requisição.',
                                abstractOperation,
                            );
                            continue;
                        }
                        const operationEvidence = [...evidence, proof(operation), proof(abstractOperation)];
                        const soapOperations = children(operation).filter(
                            (element) =>
                                element.localName === 'operation' && soapNamespaces.has(element.namespaceURI ?? ''),
                        );
                        if (soapOperations.length !== 1 || soapOperations[0]!.namespaceURI !== soapNamespace) {
                            diagnostic(
                                'WSDL_OPERATION_UNRESOLVED',
                                'Operação HTTP deve declarar uma única extensão SOAP compatível com o binding.',
                                operation,
                            );
                            continue;
                        }
                        const soapOperation = soapOperations[0]!;
                        operationEvidence.push(proof(soapOperation));
                        const version = soapNamespaces.get(soapNamespace)!;
                        const rawAction = attribute(soapOperation, 'soapAction');
                        const resolvedAction =
                            rawAction === null ? null : resolvePlaceholders(rawAction, configuration);
                        let action = resolvedAction?.value ?? null;
                        const limitations: string[] = [];
                        if (url === null) limitations.push('Endereço SOAP não resolvido ou não suportado.');
                        operationEvidence.push(...(resolvedAction?.evidence ?? []));
                        if (version === '1.2' && action !== null && !/^[a-z][a-z\d+.-]*:[^\s]*$/i.test(action)) {
                            action = null;
                            limitations.push('Action SOAP 1.2 não é uma URI absoluta.');
                            diagnostic(
                                'WSDL_SOAP_ACTION_UNRESOLVED',
                                'SOAP 1.2 exige uma URI absoluta para action quando declarada.',
                                soapOperation,
                            );
                        }
                        const actionRequired = attribute(soapOperation, 'soapActionRequired');
                        if (
                            version === '1.2' &&
                            actionRequired !== null &&
                            !['true', 'false', '1', '0'].includes(actionRequired)
                        ) {
                            limitations.push('Obrigatoriedade de action SOAP 1.2 não resolvida.');
                            diagnostic(
                                'WSDL_SOAP_ACTION_UNRESOLVED',
                                'soapActionRequired deve ser um booleano XML.',
                                soapOperation,
                            );
                        }
                        if (
                            action === null &&
                            (version === '1.1' || !['false', '0'].includes(actionRequired ?? 'true'))
                        ) {
                            limitations.push('Action obrigatória do binding SOAP/HTTP ausente ou não resolvida.');
                            diagnostic(
                                'WSDL_SOAP_ACTION_UNRESOLVED',
                                'A action obrigatória do binding SOAP/HTTP não foi resolvida.',
                                soapOperation,
                            );
                        }
                        const style =
                            attribute(soapOperation, 'style') ?? attribute(soapBinding, 'style') ?? 'document';
                        const bindingInputs = children(operation, wsdlNamespace, 'input');
                        const bodyNodes =
                            bindingInputs.length === 1 ? children(bindingInputs[0]!, soapNamespace, 'body') : [];
                        let payload: SoapQName | null = null;
                        if (
                            inputNodes.length === 1 &&
                            bodyNodes.length === 1 &&
                            style === 'document' &&
                            attribute(bodyNodes[0]!, 'use') === 'literal'
                        ) {
                            const messageName = qname(inputNodes[0]!, 'message', operationEvidence);
                            const message = messageName && named('message', messageName, inputNodes[0]!);
                            const body = bodyNodes[0]!;
                            operationEvidence.push(proof(bindingInputs[0]!), proof(body));
                            if (message) {
                                operationEvidence.push(proof(message));
                                const parts = children(message, wsdlNamespace, 'part');
                                const requested = attribute(body, 'parts')?.trim().split(/\s+/);
                                const selected = requested
                                    ? parts.filter((part) => requested.includes(attribute(part, 'name') ?? ''))
                                    : parts;
                                if (selected.length === 1 && (!requested || requested.length === 1)) {
                                    payload = qname(selected[0]!, 'element', operationEvidence);
                                }
                            }
                        }
                        if (payload === null) {
                            limitations.push(
                                'Elemento de entrada não resolvido: somente document/literal com uma parte element é suportado.',
                            );
                            diagnostic(
                                'WSDL_PAYLOAD_UNRESOLVED',
                                'Payload ausente ou não suportado; tipos XSD, RPC, encoded e múltiplas partes não são convertidos em QName de elemento.',
                                operation,
                            );
                        }
                        const fact: SoapEndpointFact = {
                            kind: 'soap_endpoint',
                            id: factId(
                                input,
                                'soap_endpoint',
                                filePath,
                                proof(operation).first,
                                proof(operation).last,
                                [serviceName, portName, bindingName, name],
                            ),
                            basis: 'contract',
                            symbol: `${serviceName}.${portName}.${name}`,
                            url,
                            soapAction: action,
                            operation: name,
                            portType: portTypeName,
                            payload,
                            service: { namespace: targetNamespace, localName: serviceName },
                            port: portName,
                            soapVersion: version,
                            evidence: uniqueEvidence(operationEvidence),
                            limitations,
                        };
                        result.facts.push(fact);
                    }
                }
            }
        } catch {
            if (intendedWsdl)
                diagnostic('WSDL_XML_INVALID', 'XML inválido ou não suportado; nenhum contrato parcial foi utilizado.');
            result.facts = result.facts.filter((fact) => !fact.evidence.some((evidence) => evidence.path === filePath));
        }
    }
    result.filesAnalyzed = [...new Set(result.filesAnalyzed)].sort(compare);
    result.filesUnsupported = [...new Set(result.filesUnsupported)].sort(compare);
    return result;
}
