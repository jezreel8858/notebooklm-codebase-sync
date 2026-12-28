import { verifyExcerpt, type Excerpt } from './mcp-repository-evidence.ts';
import type { Location } from './mcp-citations.ts';

type Proof = ReturnType<typeof verifyExcerpt>;
type Block = Location & { id: string; first: number; last: number };
const maxLines = 12;

// Assign in delivery order, scoped to a single review. Replaying the initial
// proofs followed by successful Git calls reproduces every ID without source text.
export function evidenceIndex(proofs: Proof[]) {
    const byLocation = new Map<string, Block>();
    const byId = new Map<string, Block>();
    const groups = proofs.map(({ repository, commit, path, lines }) => {
        const blocks: Block[] = [];
        for (let start = 0; start < lines.length; ) {
            const first = lines[start]!;
            let end = start;
            while (end - start + 1 < maxLines && lines[end + 1] === lines[end]! + 1) end++;
            const last = lines[end]!;
            const key = JSON.stringify([repository, commit, path, first, last]);
            let block = byLocation.get(key);
            if (!block) {
                block = { id: 'E' + (byId.size + 1), repository, commit, path, first, last };
                byLocation.set(key, block);
                byId.set(block.id, block);
            }
            blocks.push(block);
            start = end + 1;
        }
        return blocks;
    });
    return { groups, byId };
}

// Whitelist fields on both delivery paths. Never forward the proof, raw
// transport metadata or any other properties attached to the excerpt.
export function identifiedExcerpts(excerpts: Excerpt[], previous: Proof[] = []) {
    const { groups } = evidenceIndex([...previous, ...excerpts.map(verifyExcerpt)]);
    return excerpts.map(({ repository, commit, path, lines }, i) => {
        let offset = 0;
        const blocks = groups[previous.length + i]!.map(({ id, first, last }) => {
            const start = offset;
            offset += last - first + 1;
            return { id, lines: lines.slice(start, offset) };
        });
        return { repository, commit, path, blocks };
    });
}
