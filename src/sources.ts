import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { INDEXABLE_EXT, chunkFile, extOf } from './chunker';
import { normalize } from './cards';
import type { Row } from './db';
import type { Kb } from './kb';
import { extractLinks, globToRegExp, htmlToMarkdown, httpFetch } from './net';

const execFileP = promisify(execFile);

export type SourceType = 'git' | 'dir' | 'web';

export interface SourceRow {
  id: string;
  type: SourceType;
  location: string;
  project: string;
  enabled: boolean;
  allow: string[];
  refreshMin: number;
  maxPages: number;
  lastSync: string | null;
  status: string;
  error: string | null;
  stats: Record<string, number>;
}

export interface SyncStats {
  files: number;
  changed: number;
  removed: number;
  chunks: number;
  flaggedCards: number;
}

const toRow = (r: Row): SourceRow => ({
  id: String(r.id),
  type: String(r.type) as SourceType,
  location: String(r.location),
  project: String(r.project),
  enabled: Number(r.enabled) === 1,
  allow: JSON.parse(String(r.allow)),
  refreshMin: Number(r.refresh_min),
  maxPages: Number(r.max_pages),
  lastSync: (r.last_sync as string | null) ?? null,
  status: String(r.status),
  error: (r.error as string | null) ?? null,
  stats: JSON.parse(String(r.stats)),
});

export const listSources = (kb: Kb): SourceRow[] => (kb.db.prepare('SELECT * FROM sources ORDER BY id').all() as Row[]).map(toRow);
export const getSource = (kb: Kb, id: string): SourceRow | null => {
  const r = kb.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as Row | undefined;
  return r ? toRow(r) : null;
};

export interface SourceInput {
  id: string;
  type: SourceType;
  location: string;
  project?: string;
  enabled?: boolean;
  allow?: string[];
  refreshMin?: number;
  maxPages?: number;
}

export function upsertSource(kb: Kb, i: SourceInput): SourceRow {
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(i.id)) throw new Error('source id must match [a-z0-9][a-z0-9_-]{0,40}');
  if (!['git', 'dir', 'web'].includes(i.type)) throw new Error('type must be git | dir | web');
  const loc = i.location.trim();
  if (!loc) throw new Error('location is required');
  if (i.type === 'web' && !/^https?:\/\//i.test(loc)) throw new Error('web location must be an http(s) URL');
  if (i.type !== 'web' && loc.startsWith('-')) throw new Error('invalid location');
  if (i.type === 'dir' && !path.isAbsolute(loc)) throw new Error('dir location must be an absolute path');
  const cur = getSource(kb, i.id);
  kb.db
    .prepare(
      `INSERT INTO sources (id, type, location, project, enabled, allow, refresh_min, max_pages)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET type=excluded.type, location=excluded.location, project=excluded.project,
         enabled=excluded.enabled, allow=excluded.allow, refresh_min=excluded.refresh_min, max_pages=excluded.max_pages`,
    )
    .run(i.id, i.type, loc, i.project ?? cur?.project ?? 'shared', (i.enabled ?? cur?.enabled ?? true) ? 1 : 0, JSON.stringify(i.allow ?? cur?.allow ?? []), i.refreshMin ?? cur?.refreshMin ?? 0, i.maxPages ?? cur?.maxPages ?? 50);
  if (cur && i.project && cur.project !== i.project) kb.db.prepare('UPDATE chunks SET project = ? WHERE source_id = ?').run(i.project, i.id);
  return getSource(kb, i.id)!;
}

function removeChunks(kb: Kb, sourceId: string, filePath?: string): number {
  const rows = (filePath === undefined
    ? kb.db.prepare('SELECT id FROM chunks WHERE source_id = ?').all(sourceId)
    : kb.db.prepare('SELECT id FROM chunks WHERE source_id = ? AND path = ?').all(sourceId, filePath)) as Row[];
  for (const r of rows) {
    kb.db.prepare('DELETE FROM chunks_fts WHERE chunk_id = ?').run(Number(r.id));
    kb.vec.del('chunk', String(r.id));
  }
  if (filePath === undefined) kb.db.prepare('DELETE FROM chunks WHERE source_id = ?').run(sourceId);
  else kb.db.prepare('DELETE FROM chunks WHERE source_id = ? AND path = ?').run(sourceId, filePath);
  return rows.length;
}

export async function deleteSource(kb: Kb, id: string): Promise<void> {
  removeChunks(kb, id);
  kb.db.prepare('DELETE FROM files WHERE source_id = ?').run(id);
  kb.db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  await fs.rm(path.join(kb.cfg.dataDir, 'mirrors', id), { recursive: true, force: true });
}

// ---------- document producers ----------

interface Doc {
  path: string;
  content: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'vendor', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.idea', '.vscode']);
const SKIP_FILE = /(\.min\.(js|css)|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.map)$/i;
const MAX_FILE = 1_000_000;
const tick = () => new Promise<void>((r) => setImmediate(r));

async function* walk(root: string, allow: RegExp[]): AsyncGenerator<Doc> {
  let n = 0;
  async function* rec(dir: string, rel: string): AsyncGenerator<Doc> {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) yield* rec(abs, r);
      } else if (e.isFile() && INDEXABLE_EXT.has(extOf(e.name)) && !SKIP_FILE.test(e.name)) {
        if (allow.length && !allow.some((a) => a.test(r))) continue;
        const st = await fs.stat(abs);
        if (st.size > MAX_FILE) continue;
        const buf = await fs.readFile(abs);
        if (buf.includes(0)) continue; // binary
        if (++n % 25 === 0) await tick();
        yield { path: r, content: buf.toString('utf8') };
      }
    }
  }
  yield* rec(root, '');
}

async function materializeGit(kb: Kb, src: SourceRow): Promise<string> {
  const dir = path.join(kb.cfg.dataDir, 'mirrors', src.id);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const opts = { env, timeout: 180_000 };
  if (!fsSync.existsSync(path.join(dir, '.git'))) {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await execFileP('git', ['clone', '--depth', '1', '--', src.location, dir], opts);
  } else {
    await execFileP('git', ['-C', dir, 'fetch', '--depth', '1', 'origin', 'HEAD'], opts);
    await execFileP('git', ['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], opts);
  }
  return dir;
}

async function* crawlWeb(src: SourceRow, ctl: { complete: boolean }): AsyncGenerator<Doc> {
  const seed = new URL(src.location);
  const allow = src.allow.map(globToRegExp);
  const prefix = seed.pathname.replace(/[^/]*$/, '');
  const inScope = (u: URL) => (allow.length ? allow.some((r) => r.test(u.toString())) : u.origin === seed.origin && u.pathname.startsWith(prefix));

  const disallow: string[] = [];
  try {
    const res = await httpFetch(`${seed.origin}/robots.txt`, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      let applies = false;
      for (const line of (await res.text()).split(/\r?\n/)) {
        const [k, ...v] = line.split(':');
        const key = k.trim().toLowerCase();
        const val = v.join(':').trim();
        if (key === 'user-agent') applies = val === '*';
        else if (applies && key === 'disallow' && val) disallow.push(val);
      }
    }
  } catch {
    /* no robots.txt reachable: proceed */
  }

  const queue = [seed.toString()];
  const seen = new Set<string>();
  while (queue.length && seen.size < src.maxPages) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    const u = new URL(url);
    if (disallow.some((d) => u.pathname.startsWith(d))) continue;
    let res;
    try {
      res = await httpFetch(url, { headers: { 'user-agent': 'kb-gateway/0.1', accept: 'text/html,text/markdown,text/plain' }, signal: AbortSignal.timeout(15_000) });
    } catch {
      continue;
    }
    if (!res.ok) continue;
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.text();
    if (body.length > 2_000_000) continue;
    if (/html/i.test(ct)) {
      for (const l of extractLinks(body, url)) {
        const lu = new URL(l);
        lu.hash = '';
        if (inScope(lu) && !seen.has(lu.toString())) queue.push(lu.toString());
      }
      const { title, text } = htmlToMarkdown(body);
      yield { path: url, content: title && !/^#\s/.test(text) ? `# ${title}\n\n${text}` : text };
    } else if (/(markdown|plain)/i.test(ct)) yield { path: url, content: body };
    await new Promise((r) => setTimeout(r, 100));
  }
  ctl.complete = queue.length === 0;
}

// ---------- indexing ----------

async function indexOne(kb: Kb, src: SourceRow, doc: Doc, hash: string): Promise<number> {
  const parents = chunkFile(doc.path, doc.content);
  const childTexts = parents.flatMap((p) => p.children.map((c) => `${doc.path} › ${c.heading}\n${c.text}`));
  const vecs: Float32Array[] = [];
  for (let i = 0; i < childTexts.length; i += 32) vecs.push(...(await kb.embedder.embed(childTexts.slice(i, i + 32), 'passage')));

  // no awaits between BEGIN and COMMIT: atomic with respect to the event loop
  kb.db.exec('BEGIN');
  try {
    removeChunks(kb, src.id, doc.path);
    const insChunk = kb.db.prepare('INSERT INTO chunks (source_id, path, heading, parent, text, file_hash, project) VALUES (?,?,?,?,?,?,?)');
    const insFts = kb.db.prepare('INSERT INTO chunks_fts (chunk_id, text, heading, path) VALUES (?,?,?,?)');
    let vi = 0;
    for (const p of parents) {
      const pid = Number(insChunk.run(src.id, doc.path, p.heading, null, p.text, hash, src.project).lastInsertRowid);
      for (const c of p.children) {
        const cid = Number(insChunk.run(src.id, doc.path, c.heading, pid, c.text, hash, src.project).lastInsertRowid);
        insFts.run(cid, normalize(c.text), normalize(c.heading), normalize(doc.path));
        kb.vec.put('chunk', String(cid), vecs[vi++]);
      }
    }
    kb.db.prepare('INSERT INTO files (source_id, path, hash) VALUES (?,?,?) ON CONFLICT(source_id, path) DO UPDATE SET hash = excluded.hash').run(src.id, doc.path, hash);
    kb.db.exec('COMMIT');
    return vi;
  } catch (e) {
    kb.db.exec('ROLLBACK');
    throw e;
  }
}

async function indexDocs(kb: Kb, src: SourceRow, docs: AsyncIterable<Doc>, complete: () => boolean): Promise<SyncStats> {
  const existing = new Map((kb.db.prepare('SELECT path, hash FROM files WHERE source_id = ?').all(src.id) as Row[]).map((r) => [String(r.path), String(r.hash)]));
  const seen = new Set<string>();
  const st: SyncStats = { files: 0, changed: 0, removed: 0, chunks: 0, flaggedCards: 0 };
  kb.negClear('agent:'); // new or changed material may now answer questions the agent could not
  for await (const doc of docs) {
    seen.add(doc.path);
    st.files++;
    const hash = createHash('sha1').update(doc.content).digest('hex');
    if (existing.get(doc.path) === hash) continue;
    st.chunks += await indexOne(kb, src, doc, hash);
    st.changed++;
  }
  if (complete()) {
    for (const p of existing.keys()) {
      if (seen.has(p)) continue;
      removeChunks(kb, src.id, p);
      kb.db.prepare('DELETE FROM files WHERE source_id = ? AND path = ?').run(src.id, p);
      st.removed++;
    }
  }
  st.flaggedCards = flagStaleCards(kb, src.id);
  return st;
}

/** Cards that cite a file whose hash changed (or that vanished) are flagged stale so the next hit triggers re-verification. */
export function flagStaleCards(kb: Kb, sourceId: string): number {
  let n = 0;
  const rows = kb.db.prepare('SELECT id, sources FROM cards WHERE superseded_by IS NULL AND sources LIKE ?').all(`%"source_id":"${sourceId}"%`) as Row[];
  for (const r of rows) {
    const srcs = JSON.parse(String(r.sources)) as { source_id?: string; path?: string; hash?: string }[];
    for (const s of srcs) {
      if (s.source_id !== sourceId || !s.path) continue;
      const cur = kb.db.prepare('SELECT hash FROM files WHERE source_id = ? AND path = ?').get(sourceId, s.path) as Row | undefined;
      if (!cur || (s.hash && String(cur.hash) !== s.hash)) {
        kb.db
          .prepare('INSERT INTO card_flags (card_id, reason, ts) VALUES (?,?,?) ON CONFLICT(card_id) DO UPDATE SET reason = excluded.reason, ts = excluded.ts')
          .run(String(r.id), `source changed: ${sourceId}:${s.path}`, new Date().toISOString());
        n++;
        break;
      }
    }
  }
  return n;
}

const running = new WeakMap<Kb, Set<string>>();

export async function syncSource(kb: Kb, id: string): Promise<SyncStats> {
  const src = getSource(kb, id);
  if (!src) throw new Error(`unknown source ${id}`);
  const set = running.get(kb) ?? new Set<string>();
  running.set(kb, set);
  if (set.has(id)) throw new Error(`source ${id} is already syncing`);
  set.add(id);
  const setStatus = (status: string, error: string | null, stats?: SyncStats) =>
    kb.db
      .prepare('UPDATE sources SET status = ?, error = ?, last_sync = ?, stats = COALESCE(?, stats) WHERE id = ?')
      .run(status, error, new Date().toISOString(), stats ? JSON.stringify(stats) : null, id);
  kb.db.prepare("UPDATE sources SET status = 'syncing' WHERE id = ?").run(id);
  try {
    const allow = src.allow.map(globToRegExp);
    let stats: SyncStats;
    if (src.type === 'web') {
      const ctl = { complete: false };
      stats = await indexDocs(kb, src, crawlWeb(src, ctl), () => ctl.complete);
    } else {
      const root = src.type === 'git' ? await materializeGit(kb, src) : src.location;
      if (!(await fs.stat(root).catch(() => null))?.isDirectory()) throw new Error(`not a directory: ${root}`);
      stats = await indexDocs(kb, src, walk(root, allow), () => true);
    }
    setStatus('ok', null, stats);
    return stats;
  } catch (e) {
    setStatus('error', String(e instanceof Error ? e.message : e).slice(0, 500));
    throw e;
  } finally {
    set.delete(id);
  }
}

/** Sync enabled sources whose refresh interval elapsed. Errors are recorded on the source and do not stop the loop. */
export async function syncDue(kb: Kb): Promise<string[]> {
  const done: string[] = [];
  for (const s of listSources(kb)) {
    if (!s.enabled || s.refreshMin <= 0) continue;
    if (s.lastSync && Date.now() - new Date(s.lastSync).getTime() < s.refreshMin * 60_000) continue;
    try {
      await syncSource(kb, s.id);
      done.push(s.id);
    } catch {
      /* recorded in source.error */
    }
  }
  return done;
}
