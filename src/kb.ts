import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { type Card, loadCards, writeCard } from './cards';
import { type Config, type Worker, hashToken } from './config';
import { type Db, type Row, clearCardRows, getMeta, openDb, setMeta, upsertCardRows } from './db';
import { type Embedder, VectorIndex, createEmbedder } from './embed';
import { ClaudeCliRunner, LlmQueue, type Runner } from './runner';
import { Settings } from './settings';

export const cardEmbedText = (c: Pick<Card, 'questions' | 'l0'>) => `${c.questions.join('\n')}\n${c.l0}`;

/** Shared resources for every module: DB, settings, embedder, vector index, LLM queue. */
export class Kb {
  readonly db: Db;
  readonly settings: Settings;
  readonly embedder: Embedder;
  readonly vec: VectorIndex;
  readonly llm: LlmQueue;
  readonly events = new EventEmitter();
  /** Last time each worker polled for probes (used only to route probes to reachable workers). */
  readonly lastPoll = new Map<string, number>();
  /** Last authenticated contact (MCP, profile or probe) per worker name; in memory, so it resets when the gateway restarts. */
  readonly lastSeen = new Map<string, number>();

  constructor(
    readonly cfg: Config,
    opts: { db?: Db; runner?: Runner; embedder?: Embedder } = {},
  ) {
    this.db = opts.db ?? openDb(cfg.dbFile);
    this.settings = new Settings(this.db);
    this.embedder = opts.embedder ?? createEmbedder(cfg.embedder);
    this.vec = new VectorIndex(this.db);
    const runner = opts.runner ?? new ClaudeCliRunner(cfg.claudeBin);
    this.llm = new LlmQueue(runner, {
      concurrency: () => this.settings.get('cli_concurrency'),
      onCall: (c) =>
        this.db
          .prepare('INSERT INTO llm_calls (ts, purpose, model, input_tokens, output_tokens, cost_usd, duration_ms, ok, error) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(new Date().toISOString(), c.purpose, c.model ?? null, c.inputTokens ?? null, c.outputTokens ?? null, c.costUsd ?? null, c.durationMs, c.ok ? 1 : 0, c.error ?? null),
    });
    this.events.setMaxListeners(0);
  }

  /** If the embedder changed, old vectors are meaningless: drop them and force sources to re-embed on next sync. */
  async init(): Promise<void> {
    const prev = getMeta(this.db, 'embedder');
    if (prev !== this.embedder.name) {
      if (prev !== null) {
        this.vec.clear();
        this.db.exec('DELETE FROM files');
      }
      setMeta(this.db, 'embedder', this.embedder.name);
    }
  }

  // ---------- cards ----------

  async indexCard(card: Card): Promise<void> {
    upsertCardRows(this.db, card);
    if (card.supersededBy) {
      this.vec.del('card', card.id);
      this.db.prepare('DELETE FROM card_flags WHERE card_id = ?').run(card.id);
      return;
    }
    const [v] = await this.embedder.embed([cardEmbedText(card)], 'passage');
    this.vec.put('card', card.id, v);
  }

  /** Rebuild the serving index from the cards on disk (source of truth). */
  async reindexAll(): Promise<number> {
    const cards = loadCards(this.cfg.root);
    this.db.exec('BEGIN');
    try {
      clearCardRows(this.db);
      for (const c of cards) upsertCardRows(this.db, c);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.vec.invalidate('card');
    const live = cards.filter((c) => !c.supersededBy);
    for (let i = 0; i < live.length; i += 64) {
      const batch = live.slice(i, i + 64);
      const vs = await this.embedder.embed(batch.map(cardEmbedText), 'passage');
      batch.forEach((c, j) => this.vec.put('card', c.id, vs[j]));
    }
    return cards.length;
  }

  async saveCard(card: Card, commitMsg?: string): Promise<Card> {
    const written = writeCard(this.cfg.root, card);
    await this.indexCard(written);
    if (commitMsg) this.gitCommit(commitMsg);
    return written;
  }

  gitCommit(message: string): void {
    if (!this.cfg.gitCommit || !fs.existsSync(path.join(this.cfg.root, '.git'))) return;
    const git = (...a: string[]) => execFileSync('git', ['-C', this.cfg.root, '-c', 'user.name=kb-gateway', '-c', 'user.email=kb@localhost', ...a], { stdio: 'ignore' });
    try {
      git('add', '-A', 'cards');
      git('commit', '-m', message);
    } catch {
      /* nothing to commit */
    }
  }

  // ---------- workers ----------

  workerByToken(token: string): Worker | null {
    const h = hashToken(token);
    const env = this.cfg.tokens.get(h);
    if (env) return env;
    const r = this.db.prepare('SELECT name, projects FROM workers WHERE token_hash = ? AND revoked = 0').get(h) as Row | undefined;
    return r ? { name: String(r.name), projects: JSON.parse(String(r.projects)) } : null;
  }

  allWorkers(): Worker[] {
    const out = new Map<string, Worker>();
    for (const w of this.cfg.tokens.values()) out.set(w.name, w);
    for (const r of this.db.prepare('SELECT name, projects FROM workers WHERE revoked = 0').all() as Row[]) {
      out.set(String(r.name), { name: String(r.name), projects: JSON.parse(String(r.projects)) });
    }
    return [...out.values()];
  }

  // ---------- negative cache ----------

  negHit(key: string): boolean {
    const r = this.db.prepare('SELECT until FROM neg_cache WHERE key = ?').get(key) as Row | undefined;
    return !!r && new Date(String(r.until)).getTime() > Date.now();
  }
  negSet(key: string, kind: string, minutes: number): void {
    this.db
      .prepare('INSERT INTO neg_cache (key, kind, until) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET until = excluded.until')
      .run(key, kind, new Date(Date.now() + minutes * 60_000).toISOString());
  }

  negClear(prefix: string): void {
    this.db.prepare('DELETE FROM neg_cache WHERE key LIKE ?').run(`${prefix}%`);
  }

  ttlFor(volatility: Card['volatility']): number {
    return this.settings.get(volatility === 'stable' ? 'ttl_stable_days' : volatility === 'fast' ? 'ttl_fast_days' : 'ttl_slow_days');
  }
}
