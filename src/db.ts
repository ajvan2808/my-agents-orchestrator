import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type Card, hashQuestion, normalize } from './cards';

export type Db = DatabaseSync;
export type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  project TEXT NOT NULL,
  origin TEXT NOT NULL,
  volatility TEXT NOT NULL,
  verified_at TEXT,
  ttl_days INTEGER NOT NULL,
  confidence REAL NOT NULL,
  tags TEXT NOT NULL,
  questions TEXT NOT NULL,
  sources TEXT NOT NULL,
  contributors TEXT NOT NULL DEFAULT '[]',
  supersedes TEXT NOT NULL DEFAULT '[]',
  superseded_by TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  l0 TEXT NOT NULL,
  l1 TEXT NOT NULL,
  l2 TEXT NOT NULL,
  l3 TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS card_q (
  hash TEXT NOT NULL,
  card_id TEXT NOT NULL,
  PRIMARY KEY (hash, card_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  card_id UNINDEXED, questions, l0, tags,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS card_flags (
  card_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vectors (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY (kind, ref)
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,           -- git | dir | web
  location TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT 'shared',
  enabled INTEGER NOT NULL DEFAULT 1,
  allow TEXT NOT NULL DEFAULT '[]',   -- web: url glob allowlist; git/dir: path globs (empty = all)
  refresh_min INTEGER NOT NULL DEFAULT 0,
  max_pages INTEGER NOT NULL DEFAULT 50,
  last_sync TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  error TEXT,
  stats TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS files (
  source_id TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (source_id, path)
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  path TEXT NOT NULL,
  heading TEXT NOT NULL,
  parent INTEGER,               -- NULL for parents; parent chunk id for children
  text TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  project TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_src_path ON chunks (source_id, path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED, text, heading, path,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS workers (
  name TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  projects TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS requests_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  worker TEXT NOT NULL,
  question TEXT NOT NULL,
  tier TEXT NOT NULL,           -- T0 | T1 | S1 | S2 | S3 | S4 | MISS | PENDING
  card_id TEXT,
  latency_ms REAL NOT NULL,
  tokens_out INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  result TEXT                   -- JSON of the final answer for await_answer
);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  worker TEXT NOT NULL,
  request_id INTEGER,
  card_id TEXT,
  useful INTEGER NOT NULL,
  note TEXT
);
CREATE TABLE IF NOT EXISTS llm_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  purpose TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  duration_ms REAL,
  ok INTEGER NOT NULL,
  error TEXT
);
CREATE TABLE IF NOT EXISTS neg_cache (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  until TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS probes (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  project TEXT NOT NULL,
  asker TEXT NOT NULL,
  created TEXT NOT NULL,
  deadline TEXT NOT NULL,
  max_tokens INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',    -- open | closed | ingested
  request_id INTEGER
);
CREATE TABLE IF NOT EXISTS probe_targets (
  probe_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (probe_id, worker)
);
CREATE TABLE IF NOT EXISTS probe_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  probe_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  text TEXT NOT NULL,
  no_knowledge INTEGER NOT NULL,
  ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  note TEXT,
  card_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  ingested_at TEXT
);
`;

export function openDb(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  try {
    db.exec('ALTER TABLE requests_log ADD COLUMN trace TEXT'); // how the answer was produced (reuse or fresh); added after the first release
  } catch {
    /* column already there */
  }
  return db;
}

export function getMeta(db: Db, k: string): string | null {
  const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as Row | undefined;
  return r ? String(r.v) : null;
}
export function setMeta(db: Db, k: string, v: string): void {
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
}

/** Insert/replace one card in the serving tables (cards, card_q, cards_fts). Superseded cards are kept but not searchable. */
export function upsertCardRows(db: Db, c: Card): void {
  db.prepare('DELETE FROM cards WHERE id = ?').run(c.id);
  db.prepare('DELETE FROM card_q WHERE card_id = ?').run(c.id);
  db.prepare('DELETE FROM cards_fts WHERE card_id = ?').run(c.id);
  db.prepare(
    `INSERT INTO cards (id,file,project,origin,volatility,verified_at,ttl_days,confidence,tags,questions,sources,
                        contributors,supersedes,superseded_by,pinned,created_at,l0,l1,l2,l3)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    c.id, c.file, c.project, c.origin, c.volatility, c.verifiedAt, c.ttlDays, c.confidence,
    JSON.stringify(c.tags), JSON.stringify(c.questions), JSON.stringify(c.sources),
    JSON.stringify(c.contributors), JSON.stringify(c.supersedes), c.supersededBy, c.pinned ? 1 : 0, c.createdAt,
    c.l0, c.l1, c.l2, c.l3,
  );
  if (c.supersededBy) return;
  const insQ = db.prepare('INSERT OR IGNORE INTO card_q (hash, card_id) VALUES (?, ?)');
  for (const q of c.questions) insQ.run(hashQuestion(q), c.id);
  db.prepare('INSERT INTO cards_fts (card_id, questions, l0, tags) VALUES (?,?,?,?)').run(
    c.id, normalize(c.questions.join(' \n ')), normalize(c.l0), normalize(c.tags.join(' ')),
  );
}

export function clearCardRows(db: Db): void {
  db.exec('DELETE FROM cards; DELETE FROM card_q; DELETE FROM cards_fts; DELETE FROM vectors WHERE kind = \'card\';');
}
