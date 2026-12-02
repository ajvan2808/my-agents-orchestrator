import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export interface Source {
  source_id?: string;
  url?: string;
  path?: string;
  hash?: string;
  fetched?: string;
  quote?: string;
}

export type Volatility = 'stable' | 'slow' | 'fast';

export interface Card {
  id: string;
  questions: string[];
  tags: string[];
  project: string;
  /** worker_result | internal | repo | doc | web | worker_probe | model_knowledge */
  origin: string;
  volatility: Volatility;
  verifiedAt: string | null; // ISO date
  ttlDays: number;
  confidence: number;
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
  file: string;
}

// ---------- text normalisation (shared by indexing and querying) ----------

const STOP = new Set(
  (
    // vietnamese (without diacritics) + english
    'la va cua cho the nao gi bao nhieu nhu nay do co khong duoc de trong voi mot cac nhung thi ma hay ra ve ' +
    'toi minh ban hoi lam sao tai ' +
    // note: no "an" here, it collides with Vietnamese "án/ăn/ẩn" once diacritics are stripped
    'the a is are of to in for and or what how do does i can on with it this that'
  ).split(' '),
);

/** lowercase, strip diacritics (incl. đ), keep [a-z0-9] only, single spaces. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokens(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((t) => t && (t.length > 1 || /\d/.test(t)) && !STOP.has(t));
}

export function hashQuestion(q: string): string {
  return createHash('sha1').update(normalize(q)).digest('hex');
}

export function newCardId(): string {
  return `kb_${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
}

// ---------- parsing / serialising ----------

const FM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function splitSections(body: string): Record<'L0' | 'L1' | 'L2' | 'L3', string> {
  const out = { L0: '', L1: '', L2: '', L3: '' } as Record<'L0' | 'L1' | 'L2' | 'L3', string>;
  let cur: keyof typeof out | null = null;
  const buf: string[] = [];
  const flush = () => {
    if (cur) out[cur] = buf.join('\n').trim();
    buf.length = 0;
  };
  for (const line of body.split(/\r?\n/)) {
    const m = /^##\s+(L[0-3])\s*$/.exec(line);
    if (m) {
      flush();
      cur = m[1] as keyof typeof out;
    } else if (cur) buf.push(line);
  }
  flush();
  return out;
}

const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const isoOrNull = (v: unknown): string | null => {
  if (!v) return null;
  const d = new Date(String(v instanceof Date ? v.toISOString() : v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function parseCard(file: string, raw: string): Card {
  const m = FM.exec(raw);
  if (!m) throw new Error(`${file}: missing frontmatter`);
  const fm = (parseYaml(m[1]) ?? {}) as Record<string, unknown>;
  const sec = splitSections(m[2]);
  const id = String(fm.id ?? '');
  const questions = strArr(fm.questions);
  if (!id) throw new Error(`${file}: frontmatter needs "id"`);
  if (questions.length === 0) throw new Error(`${file}: frontmatter needs at least one question`);
  if (!sec.L0) throw new Error(`${file}: missing "## L0" section`);
  return {
    id,
    questions,
    tags: strArr(fm.tags),
    project: String(fm.project ?? 'shared'),
    origin: String(fm.origin ?? 'internal'),
    volatility: (['stable', 'slow', 'fast'].includes(String(fm.volatility)) ? fm.volatility : 'slow') as Volatility,
    verifiedAt: isoOrNull(fm.verified_at),
    ttlDays: Number(fm.ttl_days ?? 30),
    confidence: Number(fm.confidence ?? 0.5),
    sources: Array.isArray(fm.sources) ? (fm.sources as Source[]) : [],
    contributors: strArr(fm.contributors),
    supersedes: strArr(fm.supersedes),
    supersededBy: fm.superseded_by ? String(fm.superseded_by) : null,
    pinned: fm.pinned === true,
    createdAt: isoOrNull(fm.created_at),
    l0: sec.L0,
    l1: sec.L1,
    l2: sec.L2,
    l3: sec.L3,
    file,
  };
}

export function serializeCard(c: Card): string {
  const fm: Record<string, unknown> = {
    id: c.id,
    questions: c.questions,
    tags: c.tags,
    project: c.project,
    origin: c.origin,
    volatility: c.volatility,
    verified_at: c.verifiedAt,
    ttl_days: c.ttlDays,
    confidence: c.confidence,
    contributors: c.contributors,
    sources: c.sources,
    created_at: c.createdAt,
  };
  if (c.supersedes.length) fm.supersedes = c.supersedes;
  if (c.supersededBy) fm.superseded_by = c.supersededBy;
  if (c.pinned) fm.pinned = true;
  const parts = [`---\n${stringifyYaml(fm).trimEnd()}\n---`, `## L0\n${c.l0}`];
  if (c.l1) parts.push(`## L1\n${c.l1}`);
  if (c.l2) parts.push(`## L2\n${c.l2}`);
  if (c.l3) parts.push(`## L3\n${c.l3}`);
  return parts.join('\n') + '\n';
}

export function cardPath(root: string, id: string): string {
  const shard = createHash('sha1').update(id).digest('hex').slice(0, 2);
  return path.join(root, 'cards', shard, `${id}.md`);
}

/** Write (create or overwrite) the card file; returns the card with `file` set. */
export function writeCard(root: string, c: Card): Card {
  const file = c.file || cardPath(root, c.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeCard(c));
  return { ...c, file };
}

export function loadCards(root: string): Card[] {
  const dir = path.join(root, 'cards');
  if (!fs.existsSync(dir)) return [];
  const cards: Card[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) cards.push(parseCard(p, fs.readFileSync(p, 'utf8')));
    }
  };
  walk(dir);
  const seen = new Set<string>();
  for (const c of cards) {
    if (seen.has(c.id)) throw new Error(`duplicate card id ${c.id} (${c.file})`);
    seen.add(c.id);
  }
  return cards;
}
