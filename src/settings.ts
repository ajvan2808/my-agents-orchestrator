import type { Db, Row } from './db';

/** Runtime settings, editable from the dashboard. Stored as JSON in the DB. */
export const DEFAULTS = {
  // research ladder
  s3_enabled: true,
  s4_enabled: true,
  s4_web: false, // let the orchestrator use WebSearch/WebFetch in S4
  // agent search: the orchestrator agent itself searches cards + sources (Read/Grep/Glob); FTS/vector only give it leads
  agent_search: true,
  agent_timeout_ms: 240_000,
  router_enabled: true, // before searching, one cheap LLM call compares the question with the existing cards (reuse / adapt / none)
  router_max_cards: 60, // cards shown to the router (the most similar ones when the project has more)
  t1_direct: false, // true = answer from a fuzzy BM25/vector card match without the agent (cheap, less accurate); exact-question cache (T0) is always direct
  // uploads (dashboard): the orchestrator agent reads each uploaded file and stores what it learns as cards
  upload_max_cards: 15,
  upload_timeout_ms: 600_000,
  // probes (S3)
  probe_max_workers: 3,
  probe_max_tokens: 300,
  probe_wait_ms: 20_000, // how long ask() waits for the first answer
  probe_deadline_ms: 60_000, // how long a probe stays open
  // card matching
  min_coverage: 0.7,
  vec_threshold: 0, // 0 = auto (embedder's default threshold)
  // freshness
  ttl_stable_days: 365,
  ttl_slow_days: 30,
  ttl_fast_days: 3,
  ttl_model_days: 7, // S4 (model knowledge / web) cards
  // LLM (empty model = CLI default; aliases like "haiku" / "sonnet" work)
  model_synth: '',
  model_research: '',
  model_curate: '',
  cli_concurrency: 2,
  cli_timeout_ms: 120_000,
  research_timeout_ms: 90_000,
  // retrieval over sources (S2)
  s2_top_k: 30,
  s2_context_tokens: 3000,
  // curation
  curate_interval_min: 10,
  curate_batch: 5,
  // negative cache
  neg_cache_s3_min: 360,
  neg_cache_s4_min: 60,
  neg_cache_agent_min: 15, // an agent search that found nothing is not repeated for the same question this long (cleared when sources change)
  // metrics
  baseline_tokens: 20_000, // assumed tokens a worker would spend researching on its own (for "saved" estimate)
} as const;

export type SettingKey = keyof typeof DEFAULTS;
export type SettingsShape = { -readonly [K in SettingKey]: (typeof DEFAULTS)[K] extends boolean ? boolean : (typeof DEFAULTS)[K] extends string ? string : number };

export class Settings {
  private cache: Partial<Record<SettingKey, unknown>> | null = null;
  constructor(private db: Db) {}

  private load() {
    if (!this.cache) {
      this.cache = {};
      for (const r of this.db.prepare('SELECT k, v FROM settings').all() as Row[]) {
        if (String(r.k) in DEFAULTS) (this.cache as Record<string, unknown>)[String(r.k)] = JSON.parse(String(r.v));
      }
    }
    return this.cache;
  }

  get<K extends SettingKey>(k: K): SettingsShape[K] {
    const v = this.load()[k];
    return (v === undefined ? DEFAULTS[k] : v) as SettingsShape[K];
  }

  all(): SettingsShape {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(DEFAULTS) as SettingKey[]) out[k] = this.get(k);
    return out as SettingsShape;
  }

  /** Validates keys and types; throws on unknown keys or wrong types. */
  setMany(patch: Record<string, unknown>): SettingsShape {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS)) throw new Error(`unknown setting "${k}"`);
      const want = typeof DEFAULTS[k as SettingKey];
      if (typeof v !== want) throw new Error(`setting "${k}" must be a ${want}`);
      if (want === 'number' && (!Number.isFinite(v as number) || (v as number) < 0)) throw new Error(`setting "${k}" must be >= 0`);
    }
    for (const [k, v] of Object.entries(patch)) {
      this.db
        .prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .run(k, JSON.stringify(v));
    }
    this.cache = null;
    return this.all();
  }
}
