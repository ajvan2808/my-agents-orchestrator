import { type Source, hashQuestion, tokens } from './cards';
import type { Row } from './db';
import type { Kb } from './kb';

export interface StoredCard {
  id: string;
  project: string;
  origin: string;
  volatility: string;
  verifiedAt: string | null;
  ttlDays: number;
  confidence: number;
  tags: string[];
  questions: string[];
  sources: Source[];
  contributors: string[];
  supersedes: string[];
  supersededBy: string | null;
  pinned: boolean;
  createdAt: string | null;
  l0: string;
  l1: string;
  l2: string;
  l3: string;
}

export interface Hit {
  tier: 'T0' | 'T1';
  card: StoredCard;
  /** T1 via BM25: fraction of query tokens found in the card. */
  coverage?: number;
  /** T1 via vectors: cosine similarity. */
  similarity?: number;
  freshness: 'fresh' | 'stale' | 'unknown';
}

export function toCard(r: Row): StoredCard {
  return {
    id: String(r.id),
    project: String(r.project),
    origin: String(r.origin),
    volatility: String(r.volatility),
    verifiedAt: (r.verified_at as string | null) ?? null,
    ttlDays: Number(r.ttl_days),
    confidence: Number(r.confidence),
    tags: JSON.parse(String(r.tags)),
    questions: JSON.parse(String(r.questions)),
    sources: JSON.parse(String(r.sources)),
    contributors: JSON.parse(String(r.contributors ?? '[]')),
    supersedes: JSON.parse(String(r.supersedes ?? '[]')),
    supersededBy: (r.superseded_by as string | null) ?? null,
    pinned: Number(r.pinned) === 1,
    createdAt: (r.created_at as string | null) ?? null,
    l0: String(r.l0),
    l1: String(r.l1),
    l2: String(r.l2),
    l3: String(r.l3),
  };
}

const allowed = (c: StoredCard, projects: string[]) =>
  !c.supersededBy && (c.project === 'shared' || projects.includes(c.project));

export function freshness(kb: Kb, c: StoredCard, now = Date.now()): Hit['freshness'] {
  if (c.pinned) return 'fresh';
  if (kb.db.prepare('SELECT 1 FROM card_flags WHERE card_id = ?').get(c.id)) return 'stale';
  if (!c.verifiedAt) return 'unknown';
  return (now - new Date(c.verifiedAt).getTime()) / 86_400_000 <= c.ttlDays ? 'fresh' : 'stale';
}

export function getCard(kb: Kb, id: string, projects: string[] | null): StoredCard | null {
  const r = kb.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Row | undefined;
  if (!r) return null;
  const c = toCard(r);
  return projects === null || c.project === 'shared' || projects.includes(c.project) ? c : null;
}

const cardById = (kb: Kb, id: string): StoredCard | null => {
  const r = kb.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Row | undefined;
  return r ? toCard(r) : null;
};

function ftsCards(kb: Kb, qt: string[], limit: number): { id: string; score: number }[] {
  if (!qt.length) return [];
  const match = qt.map((t) => `"${t}"`).join(' OR ');
  return (
    kb.db
      .prepare(
        `SELECT card_id, bm25(cards_fts, 0.0, 5.0, 2.0, 1.0) AS score FROM cards_fts WHERE cards_fts MATCH ? ORDER BY score LIMIT ?`,
      )
      .all(match, limit) as Row[]
  ).map((r) => ({ id: String(r.card_id), score: Number(r.score) }));
}

/**
 * T0: exact normalised-question hash.
 * T1: BM25 candidates accepted by token coverage, or vector candidates accepted by cosine threshold.
 * No LLM involved. Returns null on miss.
 */
export async function lookup(kb: Kb, question: string, projects: string[], fuzzy = true): Promise<Hit | null> {
  const exact = kb.db
    .prepare('SELECT c.* FROM card_q q JOIN cards c ON c.id = q.card_id WHERE q.hash = ?')
    .all(hashQuestion(question)) as Row[];
  for (const r of exact) {
    const c = toCard(r);
    if (allowed(c, projects)) return { tier: 'T0', card: c, freshness: freshness(kb, c) };
  }

  if (!fuzzy) return null;
  const minCoverage = kb.settings.get('min_coverage');
  const qt = [...new Set(tokens(question))];
  let best: { card: StoredCard; coverage: number; score: number } | null = null;
  for (const cand of ftsCards(kb, qt, 10)) {
    const c = cardById(kb, cand.id);
    if (!c || !allowed(c, projects)) continue;
    const have = new Set(tokens([...c.questions, ...c.tags, c.l0].join(' ')));
    const coverage = qt.filter((t) => have.has(t)).length / qt.length;
    if (coverage < minCoverage) continue;
    if (!best || coverage > best.coverage || (coverage === best.coverage && cand.score < best.score)) {
      best = { card: c, coverage, score: cand.score };
    }
  }
  if (best) return { tier: 'T1', card: best.card, coverage: best.coverage, freshness: freshness(kb, best.card) };

  const threshold = kb.settings.get('vec_threshold') || kb.embedder.defaultThreshold;
  const [qv] = await kb.embedder.embed([question], 'query');
  for (const v of kb.vec.search('card', qv, 10)) {
    if (v.score < threshold) break;
    const c = cardById(kb, v.ref);
    if (c && allowed(c, projects)) return { tier: 'T1', card: c, similarity: v.score, freshness: freshness(kb, c) };
  }
  return null;
}

/** Loose candidates (no acceptance threshold), fused with RRF. Used as S1 context and to find likely contributors. */
export async function candidates(kb: Kb, question: string, projects: string[], k = 5): Promise<StoredCard[]> {
  const rank = new Map<string, number>();
  const add = (ids: string[]) => ids.forEach((id, i) => rank.set(id, (rank.get(id) ?? 0) + 1 / (60 + i)));
  add(ftsCards(kb, [...new Set(tokens(question))], 12).map((r) => r.id));
  const [qv] = await kb.embedder.embed([question], 'query');
  add(kb.vec.search('card', qv, 12).filter((v) => v.score > 0.2).map((v) => v.ref));
  const out: StoredCard[] = [];
  for (const [id] of [...rank.entries()].sort((a, b) => b[1] - a[1])) {
    const c = cardById(kb, id);
    if (c && allowed(c, projects)) out.push(c);
    if (out.length >= k) break;
  }
  return out;
}

/** Every card the projects may read (not superseded), newest first. */
export function allowedCards(kb: Kb, projects: string[]): StoredCard[] {
  const rows = kb.db.prepare('SELECT * FROM cards WHERE superseded_by IS NULL ORDER BY COALESCE(verified_at, created_at) DESC').all() as Row[];
  return rows.map(toCard).filter((c) => allowed(c, projects));
}
