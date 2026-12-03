import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { type Card, newCardId } from './cards';
import { INDEXABLE_EXT, extOf } from './chunker';
import type { Row } from './db';
import type { Kb } from './kb';
import { BadLlmOutput, DigestSchema, SYSTEM, parseWith, uploadPrompt } from './prompts';
import { quoteAppears } from './rag';
import { RateLimitError } from './runner';
import { getSource, syncSource, upsertSource } from './sources';

const run = promisify(execFile);
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;
const TEXT_EXT = new Set([...INDEXABLE_EXT, 'csv', 'tsv', 'log', 'xml', 'ini', 'cfg', 'conf', 'properties', 'env', 'rtf']);

export interface UploadRow {
  id: string;
  name: string;
  size: number;
  project: string;
  status: 'uploaded' | 'reading' | 'done' | 'indexed' | 'failed';
  error: string | null;
  note: string | null;
  cards: number;
  createdAt: string;
  ingestedAt: string | null;
}

const toRow = (r: Row): UploadRow => ({
  id: String(r.id),
  name: String(r.name),
  size: Number(r.size),
  project: String(r.project),
  status: String(r.status) as UploadRow['status'],
  error: (r.error as string | null) ?? null,
  note: (r.note as string | null) ?? null,
  cards: (JSON.parse(String(r.card_ids)) as string[]).length,
  createdAt: String(r.created_at),
  ingestedAt: (r.ingested_at as string | null) ?? null,
});

export const listUploads = (kb: Kb): UploadRow[] => (kb.db.prepare('SELECT * FROM uploads ORDER BY created_at DESC').all() as Row[]).map(toRow);
const getUpload = (kb: Kb, id: string): Row | undefined => kb.db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as Row | undefined;

const safeName = (n: string): string => {
  const base = path.basename(String(n).replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
  if (!base || base === '.' || base === '..') throw new Error('invalid file name');
  return base;
};
const safeProject = (p: string): string => {
  const v = String(p || 'shared').toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
  return v || 'shared';
};

const uploadsRoot = (kb: Kb, project: string) => path.join(kb.cfg.dataDir, 'uploads', project);
const sourceIdOf = (project: string) => `uploads-${project}`;

// ---------- text extraction (only so the file can be searched; the agent reads the original too) ----------

const xmlText = (xml: string): string =>
  xml
    .replace(/<\/(w:p|a:p|text:p|text:h|row|si)>/g, '\n')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

async function unzipEntry(file: string, entry: string): Promise<string> {
  try {
    return (await run('unzip', ['-p', file, entry], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })).stdout;
  } catch {
    return '';
  }
}

async function zipEntries(file: string): Promise<string[]> {
  try {
    return (await run('unzip', ['-Z1', file], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 })).stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Returns searchable text for a file, or '' when it has none (images, unknown binaries: the agent reads those itself). */
export async function extractText(file: string): Promise<string> {
  const ext = extOf(file);
  try {
    if (ext === 'docx' || ext === 'dotx') return xmlText(await unzipEntry(file, 'word/document.xml'));
    if (ext === 'pptx') {
      const slides = (await zipEntries(file)).filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e)).sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
      const out: string[] = [];
      for (const s of slides) out.push(xmlText((await unzipEntry(file, s)).replace(/<\/a:p>/g, '</a:p>')));
      return out.join('\n\n');
    }
    if (ext === 'xlsx') return xmlText(await unzipEntry(file, 'xl/sharedStrings.xml'));
    if (ext === 'odt' || ext === 'ods' || ext === 'odp') return xmlText(await unzipEntry(file, 'content.xml'));
    if (ext === 'pdf') {
      try {
        return (await run('pdftotext', ['-layout', file, '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 })).stdout.trim();
      } catch {
        return ''; // no pdftotext installed: the agent reads the PDF itself
      }
    }
  } catch {
    /* fall through */
  }
  return '';
}

/** Expand a zip into a sibling folder (bounded) and write .txt sidecars for office/pdf files so they become searchable. */
async function prepare(dir: string, file: string): Promise<string | null> {
  const ext = extOf(file);
  let note: string | null = null;
  if (ext === 'zip') {
    const entries = await zipEntries(file);
    if (entries.length > MAX_ZIP_ENTRIES) return `zip có ${entries.length} mục (tối đa ${MAX_ZIP_ENTRIES}): chưa giải nén`;
    const target = path.join(dir, `${path.basename(file)}.unzipped`);
    try {
      await run('unzip', ['-o', '-q', file, '-d', target], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e) {
      return `không giải nén được zip: ${String((e as Error).message).slice(0, 120)}`;
    }
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(path.join(d, x.name)) : x.isSymbolicLink() ? [] : [path.join(d, x.name)]));
    for (const f of walk(target)) await prepare(path.dirname(f), f);
    note = `đã giải nén ${entries.length} mục`;
  } else if (!TEXT_EXT.has(ext)) {
    const text = await extractText(file);
    if (text) fs.writeFileSync(`${file}.txt`, text);
    else if (!['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf'].includes(ext)) note = `không trích được văn bản từ .${ext || '(không đuôi)'}`;
  }
  return note;
}

// ---------- upload / ingest / delete ----------

export async function saveUpload(kb: Kb, nameIn: string, data: Buffer, projectIn: string): Promise<UploadRow> {
  if (!data.length) throw new Error('file is empty');
  const name = safeName(nameIn);
  const project = safeProject(projectIn);
  const id = `u${randomBytes(6).toString('hex')}`;
  const dir = path.join(uploadsRoot(kb, project), id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  const note = await prepare(dir, file);
  const sid = sourceIdOf(project);
  if (!getSource(kb, sid)) upsertSource(kb, { id: sid, type: 'dir', location: uploadsRoot(kb, project), project });
  await syncSource(kb, sid); // searchable right away (also clears the 'agent found nothing' cache)
  kb.db.prepare('INSERT INTO uploads (id, name, size, project, status, note, created_at) VALUES (?,?,?,?,?,?,?)').run(id, name, data.length, project, 'uploaded', note, new Date().toISOString());
  return toRow(getUpload(kb, id)!);
}

function filesIn(dir: string): { abs: string; rel: string; size: number }[] {
  const out: { abs: string; rel: string; size: number }[] = [];
  const walk = (d: string) => {
    for (const x of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, x.name);
      if (x.isDirectory()) walk(abs);
      else if (x.isFile()) out.push({ abs, rel: path.relative(dir, abs).split(path.sep).join('/'), size: fs.statSync(abs).size });
    }
  };
  walk(dir);
  return out.slice(0, 400);
}

/** The orchestrator agent reads the upload and writes cards. Safe to run again: earlier cards of the same upload are replaced. */
export async function ingestUpload(kb: Kb, id: string): Promise<UploadRow> {
  const row = getUpload(kb, id);
  if (!row) throw new Error('not found');
  const project = String(row.project);
  const dir = fs.realpathSync(path.join(uploadsRoot(kb, project), id));
  kb.db.prepare("UPDATE uploads SET status = 'reading', error = NULL WHERE id = ?").run(id);
  try {
    const files = filesIn(dir);
    const maxCards = kb.settings.get('upload_max_cards');
    const res = await kb.llm.run({
      purpose: 'ingest',
      prompt: uploadPrompt({ dir, files: files.map((f) => ({ path: f.rel, size: f.size })), maxCards }),
      system: SYSTEM,
      model: kb.settings.get('model_synth') || undefined,
      tools: ['Read', 'Grep', 'Glob'],
      cwd: dir,
      timeoutMs: kb.settings.get('upload_timeout_ms'),
    });
    let out;
    try {
      out = parseWith(DigestSchema, res.text);
    } catch (e) {
      if (!(e instanceof BadLlmOutput)) throw e;
      throw new Error('orchestrator trả về kết quả không đọc được; thử lại');
    }
    for (const old of JSON.parse(String(row.card_ids)) as string[]) await removeCard(kb, old);
    const sid = sourceIdOf(project);
    const made: string[] = [];
    let dropped = 0;
    for (const c of out.cards.slice(0, maxCards)) {
      const sources: Card['sources'] = [];
      for (const ci of c.citations) {
        const abs = path.resolve(dir, ci.ref);
        if (!abs.startsWith(dir + path.sep) || !fs.existsSync(abs)) continue;
        const real = fs.realpathSync(abs);
        if (!real.startsWith(dir + path.sep)) continue;
        const side = fs.existsSync(`${real}.txt`) ? fs.readFileSync(`${real}.txt`, 'utf8') : TEXT_EXT.has(extOf(real)) ? fs.readFileSync(real, 'utf8') : null;
        if (ci.quote && side !== null && !quoteAppears(ci.quote, side)) continue; // paraphrased or invented quote
        const rel = `${id}/${path.relative(dir, real).split(path.sep).join('/')}`;
        const f = kb.db.prepare('SELECT hash FROM files WHERE source_id = ? AND path = ?').get(sid, rel) as Row | undefined;
        sources.push({ source_id: sid, path: rel, ...(f ? { hash: String(f.hash) } : {}), ...(ci.quote ? { quote: ci.quote.slice(0, 300) } : {}) });
      }
      if (!sources.length) {
        dropped++;
        continue;
      }
      const verifiable = c.citations.some((ci) => ci.quote);
      const now = new Date().toISOString();
      const card: Card = {
        id: newCardId(),
        questions: [...new Set(c.questions.map((x) => x.trim()).filter(Boolean))].slice(0, 5),
        tags: [...new Set(['upload', ...c.tags.map((t) => t.toLowerCase())])].slice(0, 10),
        project,
        origin: 'doc',
        volatility: c.volatility,
        verifiedAt: now,
        ttlDays: kb.ttlFor(c.volatility),
        confidence: Math.round(Math.min(c.confidence, verifiable ? 0.9 : 0.6) * 100) / 100,
        sources,
        contributors: ['upload'],
        supersedes: [],
        supersededBy: null,
        pinned: false,
        createdAt: now,
        l0: c.l0.trim().slice(0, 700),
        l1: c.l1.trim(),
        l2: c.l2.trim(),
        l3: '',
        file: '',
      };
      made.push((await kb.saveCard(card, `kb: add ${card.id} (upload ${id})`)).id);
    }
    const status = made.length ? 'done' : 'indexed';
    const note = [out.summary.slice(0, 200), dropped ? `${dropped} thẻ bị bỏ vì trích dẫn không kiểm chứng được` : '', !made.length ? 'chưa tạo được thẻ nào; tệp vẫn tìm kiếm được' : ''].filter(Boolean).join(' · ');
    kb.db.prepare('UPDATE uploads SET status = ?, note = COALESCE(NULLIF(?, \'\'), note), card_ids = ?, ingested_at = ? WHERE id = ?').run(status, note, JSON.stringify(made), new Date().toISOString(), id);
  } catch (e) {
    const msg = e instanceof RateLimitError ? 'Orchestrator đang chạm hạn mức LLM; thử lại sau' : String(e instanceof Error ? e.message : e).slice(0, 300);
    kb.db.prepare("UPDATE uploads SET status = 'failed', error = ? WHERE id = ?").run(msg, id);
  }
  return toRow(getUpload(kb, id)!);
}

async function removeCard(kb: Kb, id: string): Promise<void> {
  const r = kb.db.prepare('SELECT file FROM cards WHERE id = ?').get(id) as Row | undefined;
  if (!r) return;
  fs.mkdirSync(path.join(kb.cfg.root, 'archive'), { recursive: true });
  const f = String(r.file);
  if (fs.existsSync(f)) fs.renameSync(f, path.join(kb.cfg.root, 'archive', `${id}.md`));
  for (const t of ['cards', 'card_q', 'card_flags']) kb.db.prepare(`DELETE FROM ${t} WHERE ${t === 'card_q' || t === 'card_flags' ? 'card_id' : 'id'} = ?`).run(id);
  kb.db.prepare('DELETE FROM cards_fts WHERE card_id = ?').run(id);
  kb.vec.del('card', id);
}

export async function deleteUpload(kb: Kb, id: string): Promise<boolean> {
  const row = getUpload(kb, id);
  if (!row) return false;
  const project = String(row.project);
  for (const c of JSON.parse(String(row.card_ids)) as string[]) await removeCard(kb, c);
  fs.rmSync(path.join(uploadsRoot(kb, project), id), { recursive: true, force: true });
  kb.db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
  kb.gitCommit(`kb: remove upload ${id}`);
  if (getSource(kb, sourceIdOf(project))) await syncSource(kb, sourceIdOf(project)); // drops its chunks
  return true;
}
