import { normalize, tokens } from './cards';
import type { Row } from './db';
import type { Kb } from './kb';

export interface ChunkHit {
  id: number;
  sourceId: string;
  path: string;
  heading: string;
  text: string;
  parentId: number | null;
  parentText: string;
  fileHash: string;
  score: number;
}

export interface ContextRef {
  label: string; // S1, S2, ...
  sourceId: string;
  path: string;
  heading: string;
  fileHash: string;
  /** Exact text shown to the LLM for this reference (used to verify quotes). */
  text: string;
}

const RRF_K = 60;

/** Hybrid retrieval over source chunks: BM25 ∪ vector, fused with reciprocal-rank fusion, ACL- and enabled-filtered. */
export async function searchChunks(kb: Kb, query: string, projects: string[], k: number): Promise<ChunkHit[]> {
  const rank = new Map<number, number>();
  const add = (ids: number[]) => ids.forEach((id, i) => rank.set(id, (rank.get(id) ?? 0) + 1 / (RRF_K + i)));

  const qt = [...new Set(tokens(query))];
  if (qt.length) {
    const match = qt.map((t) => `"${t}"`).join(' OR ');
    const rows = kb.db
      .prepare('SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts, 0.0, 1.0, 2.0, 1.0) LIMIT ?')
      .all(match, k * 2) as Row[];
    add(rows.map((r) => Number(r.chunk_id)));
  }
  const [qv] = await kb.embedder.embed([query], 'query');
  add(kb.vec.search('chunk', qv, k * 2).filter((v) => v.score > 0.15).map((v) => Number(v.ref)));

  const out: ChunkHit[] = [];
  for (const [id, score] of [...rank.entries()].sort((a, b) => b[1] - a[1])) {
    const r = kb.db
      .prepare(
        `SELECT c.*, p.text AS parent_text, s.enabled AS enabled
         FROM chunks c LEFT JOIN chunks p ON p.id = c.parent JOIN sources s ON s.id = c.source_id WHERE c.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!r || Number(r.enabled) !== 1) continue;
    const project = String(r.project);
    if (project !== 'shared' && !projects.includes(project)) continue;
    out.push({
      id,
      sourceId: String(r.source_id),
      path: String(r.path),
      heading: String(r.heading),
      text: String(r.text),
      parentId: r.parent === null ? null : Number(r.parent),
      parentText: String(r.parent_text ?? r.text),
      fileHash: String(r.file_hash),
      score,
    });
    if (out.length >= k) break;
  }
  return out;
}

/**
 * Pack retrieved chunks into a context block under a token budget. One block per parent (section), labelled [S1], [S2]…
 * so the LLM can cite them and the gateway can verify the citations.
 */
export function buildContext(hits: ChunkHit[], budgetTokens: number, labelPrefix = 'S'): { text: string; refs: ContextRef[] } {
  const budget = budgetTokens * 4;
  const seen = new Set<number>();
  const refs: ContextRef[] = [];
  const blocks: string[] = [];
  let used = 0;
  for (const h of hits) {
    const key = h.parentId ?? h.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const body = (h.parentText.length > 2500 ? centered(h.parentText, h.text, 2500) : h.parentText).trim();
    const label = `${labelPrefix}${refs.length + 1}`;
    const block = `[${label}] ${h.sourceId}:${h.path} › ${h.heading}\n${body}`;
    if (used + block.length > budget && refs.length > 0) break;
    used += block.length;
    blocks.push(block);
    refs.push({ label, sourceId: h.sourceId, path: h.path, heading: h.heading, fileHash: h.fileHash, text: body });
  }
  return { text: blocks.join('\n\n---\n\n'), refs };
}

/** Window of `max` chars of `parent` around the child snippet. */
function centered(parent: string, child: string, max: number): string {
  const i = parent.indexOf(child.slice(0, 80));
  if (i < 0) return parent.slice(0, max);
  const start = Math.max(0, Math.min(i - Math.floor((max - child.length) / 2), parent.length - max));
  return parent.slice(start, start + max);
}

/** True when `quote` (after normalisation) appears inside `haystack`. Used to verify LLM citations. */
export function quoteAppears(quote: string, haystack: string): boolean {
  const q = normalize(quote);
  return q.length >= 8 && normalize(haystack).includes(q);
}
