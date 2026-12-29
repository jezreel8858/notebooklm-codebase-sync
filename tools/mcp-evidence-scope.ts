import type { Finding, Location } from './mcp-citations.ts';
import type { identifyClaims } from './mcp-claim-ids.ts';
import type { evidenceIndex } from './mcp-evidence-ids.ts';

type Block = ReturnType<typeof evidenceIndex>['groups'][number][number];
type Bound = { byId: Map<string, Block>; lines: Map<string, Map<number, string>> };
type Claims = ReturnType<typeof identifyClaims>['index'];
type Reason = 'UNBOUND' | 'CLAIM' | 'CALLER' | 'UNRESOLVED' | 'AMBIGUOUS_PROOF';
type Check = { row: number; part?: number; ref: string; reason: Reason; witnesses: string[] };

const name = (file: Location) => file.path.split('/').at(-1)!;
const sameRevision = (a: Location, b: Location) => a.repository === b.repository && a.commit === b.commit;
const sameFile = (a: Location, b: Location) => sameRevision(a, b) && a.path === b.path;
const location = (a: Location) => JSON.stringify([a.repository, a.commit, a.path]);
const key = (s: string) => s.replace(/[._-]/g, '').toLowerCase();
const family = (b: Block) => key(name(b).replace(/\.[^.]+$/, '')).replace(/impl$/, '');

// A client using a literal endpoint can itself be a separate leg. A local
// receiver match elsewhere in this paragraph cannot establish its ownership.
function client(lines: Map<number, string>) {
    return [...lines.values()].some((line) =>
        /^\s*(?:[\w$.]+\s*(?:=\s*)?)?\.?(?:path|uri|fetch|get|post|put|patch|delete)\s*\(\s*["']\/[^"']+["']/i.test(
            line,
        ),
    );
}

// A receiver is a disambiguation hint, not a call graph. Match whole names,
// including interface/implementation pairs. Do not search omitted Git lines.
function calls(lines: Map<number, string>) {
    const result = new Set<string>();
    for (const line of lines.values()) {
        const code = line
            .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60|\/\*.*?\*\//g, ' ')
            .split(/\/\/|\/\*|#/)[0]!;
        if (/^\s*\*/.test(code)) continue;
        for (const m of code.matchAll(
            /([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\??\.|->|::)\s*[\p{L}_$][\p{L}\p{N}_$]*\s*\(/gu,
        )) {
            result.add(key(m[1]!));
        }
    }
    return result;
}

export function evidenceScope(bound: Bound, claims: Claims, findings: Finding[]) {
    const checks: Check[] = [];
    const files = new Map<string, Map<string, Block>>();
    const receivers = new Map<string, Set<string>>();
    const cited = new Map<number, Location[]>();
    for (const b of bound.byId.values()) {
        const lines = bound.lines.get(b.id);
        if (!lines) continue;
        const group = files.get(name(b)) ?? new Map<string, Block>();
        group.set(location(b), b);
        files.set(name(b), group);
        receivers.set(b.id, calls(lines));
    }
    // The parser locates a citation on a row, not inside a particular clause.
    // Never assign that row's target to an arbitrary sibling claim.
    const unique = new Map<number, string | null>();
    for (const c of claims.values()) unique.set(c.row, unique.has(c.row) ? null : c.id);
    for (const f of findings) {
        if (f.status !== 'LOCATED' || !f.target || !unique.get(f.row)) continue;
        const targets = cited.get(f.row) ?? [];
        targets.push(f.target);
        cited.set(f.row, targets);
    }

    function check(row: number, refs: string[], ids: string[], decisive?: string, part?: number, individual = false) {
        const blocks = [...new Set(refs)].map((id) => bound.byId.get(id)!);
        const origins = (id: string) => cited.get(claims.get(id)!.row) ?? [];
        const anchors = ids.flatMap(origins);
        let ok = true;
        for (const b of blocks) {
            function record(reason: Reason, witnesses: string[] = []) {
                checks.push({ row, ...(part ? { part } : {}), ref: b.id, reason, witnesses });
                if (reason !== 'UNRESOLVED') ok = false;
            }
            if (!bound.lines.has(b.id)) {
                record('UNBOUND');
                continue;
            }
            const anchorsForFile = anchors.filter((a) => name(a) === name(b));
            const decisiveRef = b.id === decisive;
            const linked = anchorsForFile.some((a) => sameFile(a, b));
            if (anchorsForFile.length && (!decisive || decisiveRef)) {
                // A match for one passage must never excuse a conflicting origin
                // for a different passage attached to the same conclusion.
                const conflicts = individual
                    ? [...new Set(ids)].filter((id) => {
                          const own = origins(id).filter((a) => name(a) === name(b));
                          return own.length > 0 && !own.some((a) => sameFile(a, b));
                      })
                    : linked
                      ? []
                      : ids;
                if (conflicts.length) {
                    record('CLAIM', conflicts);
                    continue;
                }
            }
            const group = files.get(name(b))!;
            if (group.size < 2) continue;
            const stem = key(name(b).replace(/\.[^.]+$/, ''));
            const owners = new Set([stem, stem.replace(/impl$/, '')].filter(Boolean));
            const callers = blocks.filter((c) => {
                if (name(c) === name(b)) return false;
                const names = receivers.get(c.id);
                return names && [...owners].some((owner) => names.has(owner));
            });
            const candidates = [...group.values()].filter((file) => callers.some((c) => sameRevision(c, file)));
            const witnesses = callers.map((c) => c.id);
            const local = candidates.some((file) => sameFile(file, b));
            if (candidates.length && !local) {
                const compared = blocks.some((other) => candidates.some((file) => sameFile(file, other)));
                const remote = blocks.some(
                    (other) =>
                        sameRevision(other, b) &&
                        family(other) === family(b) &&
                        client(bound.lines.get(other.id) ?? new Map()),
                );
                if (decisiveRef || (!compared && !remote)) record('CALLER', witnesses);
                else record('UNRESOLVED', witnesses);
            } else if (candidates.length !== 1 && !linked) {
                record(decisiveRef ? 'AMBIGUOUS_PROOF' : 'UNRESOLVED', witnesses);
            }
        }
        return ok;
    }
    function append(parts: string[]) {
        if (!checks.length) return;
        const reasons: Record<Reason, string> = {
            UNBOUND: 'sem vínculo íntegro com o trecho entregue',
            CLAIM: 'arquivo ou revisão divergente da citação localizada na afirmação',
            CALLER: 'origem divergente do chamador citado para este homônimo',
            AMBIGUOUS_PROOF: 'a objeção não identifica uma única origem para esta prova',
            UNRESOLVED: 'homônimo sem origem única pelo caminho de chamada. Conferir o vínculo manualmente',
        };
        const groups = new Map<string, string[]>();
        for (const x of checks) {
            const label =
                'Linha ' +
                x.row +
                (x.part ? '.' + x.part : '') +
                ' — ' +
                reasons[x.reason] +
                (x.witnesses.length ? ' (' + x.witnesses.join(', ') + ')' : '');
            const ids = groups.get(label) ?? [];
            ids.push(x.ref);
            groups.set(label, ids);
        }
        parts.push(
            '## Origem das evidências\n\n' +
                [...groups].map(([label, ids]) => '- ' + label + ' · ' + ids.join(', ')).join('\n'),
        );
    }
    return { check, checks, append };
}
