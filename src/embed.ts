import { normalize } from './cards';
import type { Db, Row } from './db';

export type EmbedKind = 'query' | 'passage';

export interface Embedder {
  readonly name: string;
  readonly dim: number;
  /** Cosine similarity at/above which a vector match is trusted as a card hit (used when the vec_threshold setting is 0 = auto). */
  readonly defaultThreshold: number;
  embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]>;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function l2(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/**
 * Feature-hashing embedder: word unigrams + bigrams + char trigrams hashed into `dim` buckets.
 * Zero dependencies and fully offline. Captures lexical/morphological similarity, NOT semantics:
 * use a transformers embedder when paraphrase recall matters.
 */
export class HashEmbedder implements Embedder {
  readonly name = 'hash-384';
  // measured: related queries score ~0.3-0.6 against a card, unrelated ~0.1
  readonly defaultThreshold = 0.5;
  constructor(readonly dim = 384) {}
  async embed(texts: string[], _kind?: EmbedKind): Promise<Float32Array[]> {
    return texts.map((t) => this.one(t));
  }
  private add(v: Float32Array, feat: string, w: number) {
    const h = fnv1a(feat);
    v[h % this.dim] += (h & 0x80000000 ? -1 : 1) * w;
  }
  private one(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    const words = normalize(text).split(' ').filter(Boolean);
    words.forEach((w, i) => {
      this.add(v, `u:${w}`, 1);
      if (i > 0) this.add(v, `b:${words[i - 1]} ${w}`, 0.6);
      const p = `^${w}$`;
      for (let k = 0; k + 3 <= p.length; k++) this.add(v, `c:${p.slice(k, k + 3)}`, 0.25);
    });
    return l2(v);
  }
}

/** Local transformer embedder (optional dependency `@huggingface/transformers`, downloads the model on first use). */
export class TransformersEmbedder implements Embedder {
  readonly name: string;
  readonly dim = 384;
  // not calibrated: measure on real data before relying on it
  readonly defaultThreshold = 0.88;
  private pipe: Promise<(t: string[], o: object) => Promise<{ tolist(): number[][] }>> | null = null;
  constructor(private model: string) {
    this.name = `tf:${model}`;
  }
  private load() {
    this.pipe ??= (async () => {
      let mod: any;
      try {
        // @ts-ignore optional dependency
        mod = await import('@huggingface/transformers');
      } catch {
        throw new Error('KOA_EMBEDDER=transformers:* needs `npm i @huggingface/transformers`');
      }
      return mod.pipeline('feature-extraction', this.model, { dtype: 'q8' });
    })();
    return this.pipe;
  }
  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    const pipe = await this.load();
    const prefix = /e5/i.test(this.model) ? (kind === 'query' ? 'query: ' : 'passage: ') : '';
    const out = await pipe(texts.map((t) => prefix + t), { pooling: 'mean', normalize: true });
    return out.tolist().map((a) => Float32Array.from(a));
  }
}

export function createEmbedder(spec: string): Embedder {
  if (spec === 'hash') return new HashEmbedder();
  if (spec.startsWith('transformers:')) return new TransformersEmbedder(spec.slice('transformers:'.length));
  throw new Error(`unknown embedder "${spec}" (use "hash" or "transformers:<model>")`);
}

export const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

interface Matrix {
  refs: string[];
  dim: number;
  data: Float32Array;
}

/** Brute-force cosine search over vectors stored in SQLite; matrices are cached per kind and rebuilt lazily after writes. */
export class VectorIndex {
  private cache = new Map<string, Matrix>();
  constructor(private db: Db) {}

  put(kind: string, ref: string, vec: Float32Array): void {
    const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.db
      .prepare(
        'INSERT INTO vectors (kind, ref, dim, vec) VALUES (?,?,?,?) ON CONFLICT(kind, ref) DO UPDATE SET dim=excluded.dim, vec=excluded.vec',
      )
      .run(kind, ref, vec.length, buf);
    this.cache.delete(kind);
  }
  del(kind: string, ref: string): void {
    this.db.prepare('DELETE FROM vectors WHERE kind = ? AND ref = ?').run(kind, ref);
    this.cache.delete(kind);
  }
  clear(kind?: string): void {
    if (kind) this.db.prepare('DELETE FROM vectors WHERE kind = ?').run(kind);
    else this.db.exec('DELETE FROM vectors');
    this.cache.clear();
  }
  invalidate(kind: string): void {
    this.cache.delete(kind);
  }
  private matrix(kind: string): Matrix {
    let m = this.cache.get(kind);
    if (m) return m;
    const rows = this.db.prepare('SELECT ref, dim, vec FROM vectors WHERE kind = ?').all(kind) as Row[];
    const dim = rows.length ? Number(rows[0].dim) : 0;
    const data = new Float32Array(rows.length * dim);
    const refs: string[] = [];
    rows.forEach((r, i) => {
      const b = r.vec as Uint8Array;
      data.set(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), i * dim);
      refs.push(String(r.ref));
    });
    m = { refs, dim, data };
    this.cache.set(kind, m);
    return m;
  }
  search(kind: string, q: Float32Array, k: number, accept?: (ref: string) => boolean): { ref: string; score: number }[] {
    const m = this.matrix(kind);
    if (!m.refs.length || m.dim !== q.length) return [];
    const out: { ref: string; score: number }[] = [];
    for (let i = 0; i < m.refs.length; i++) {
      if (accept && !accept(m.refs[i])) continue;
      let s = 0;
      const off = i * m.dim;
      for (let j = 0; j < m.dim; j++) s += m.data[off + j] * q[j];
      out.push({ ref: m.refs[i], score: s });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }
}
