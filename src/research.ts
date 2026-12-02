import { type Card, type Source, hashQuestion, newCardId } from './cards';
import type { Worker } from './config';
import type { Row } from './db';
import type { Kb } from './kb';
import { BadLlmOutput, SYSTEM, type SynthOut, SynthSchema, parseWith, s4Prompt, synthPrompt } from './prompts';
import { type ProbeAnswer, createProbe, getAnswers, s3NegKey, waitForAnswers } from './probes';
import { buildContext, quoteAppears, searchChunks } from './rag';
import { type StoredCard, candidates, getCard } from './retrieve';
import { RateLimitError } from './runner';

export type Step = 'S1' | 'S2' | 'S3' | 'S4';

export interface ResearchResult {
  status: 'done' | 'unknown';
  step?: Step;
  card?: Card;
  /** False when the card could not be stored safely (e.g. it mixes two private projects). */
  persisted?: boolean;
  /** status 'unknown' but a probe is still open: a worker may yet answer. */
  pendingProbe?: boolean;
}

const SYSTEM_WORKER = (projects: string[]): Worker => ({ name: 'system', projects });

/** A card derived from several projects must not be readable by people who only have one of them. */
function scopeOf(projects: string[]): { project: string; ok: boolean } {
  const priv = [...new Set(projects.filter((p) => p && p !== 'shared'))];
  if (priv.length === 0) return { project: 'shared', ok: true };
  return { project: priv[0], ok: priv.length === 1 };
}

const mergeSources = (lists: Source[][]): Source[] => {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const s of lists.flat()) {
    const k = `${s.source_id ?? ''}|${s.url ?? ''}|${s.path ?? ''}|${s.hash ?? ''}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  return out;
};

export class Researcher {
  private inflight = new Map<string, Promise<ResearchResult>>();
  private late = new Set<string>();
  private revalidating = new Set<string>();

  constructor(private kb: Kb) {
    kb.events.on('probe:answer', (id: string) => void this.onLateAnswer(id).catch(() => undefined));
  }

  /** Single-flight: identical questions (same project scope) share one research run. */
  run(question: string, worker: Worker, project: string | undefined, requestId?: number): Promise<ResearchResult> {
    const proj = project && worker.projects.includes(project) ? project : 'shared';
    const key = `${[...worker.projects].sort().join('+')}|${proj}|${hashQuestion(question)}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.execute(question, worker, proj, requestId).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private hasSources(): boolean {
    return !!this.kb.db.prepare('SELECT 1 FROM sources WHERE enabled = 1 AND last_sync IS NOT NULL LIMIT 1').get();
  }

  private async execute(q: string, worker: Worker, project: string, requestId?: number): Promise<ResearchResult> {
    const kb = this.kb;
    const cands = await candidates(kb, q, worker.projects, 5);

    if (cands.length) {
      const r = await this.stepS1(q, cands, project);
      if (r) return r;
    }
    if (this.hasSources()) {
      const r = await this.stepS2(q, cands, worker, project);
      if (r) return r;
    }
    const s3 = await this.stepS3(q, worker, project, cands, requestId);
    if (s3 && s3 !== 'waiting') return s3;
    const s4 = await this.stepS4(q, project);
    if (s4) return s4;
    return { status: 'unknown', pendingProbe: s3 === 'waiting' };
  }

  // ---------------- LLM helper ----------------

  private async synth(purpose: string, model: string, prompt: string, tools: string[]): Promise<SynthOut | null> {
    const kb = this.kb;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await kb.llm.run({ purpose, prompt, system: SYSTEM, model: model || undefined, tools, timeoutMs: kb.settings.get('cli_timeout_ms') });
      try {
        return parseWith(SynthSchema, res.text);
      } catch (e) {
        if (!(e instanceof BadLlmOutput)) throw e;
        if (attempt === 1) return null;
      }
    }
    return null;
  }

  private async makeCard(
    q: string,
    s: SynthOut,
    o: { origin: string; project: string; save: boolean; sources: Source[]; contributors?: string[]; confidenceCap: number; ttlDays?: number; volatility?: Card['volatility']; extraTags?: string[] },
  ): Promise<ResearchResult> {
    const kb = this.kb;
    const vol = o.volatility ?? s.volatility;
    const now = new Date().toISOString();
    const card: Card = {
      id: newCardId(),
      questions: [...new Set([q, ...s.aliases.slice(0, 4)])],
      tags: [...new Set([...s.tags.map((t) => t.toLowerCase()), ...(o.extraTags ?? [])])].slice(0, 10),
      project: o.project,
      origin: o.origin,
      volatility: vol,
      verifiedAt: now,
      ttlDays: o.ttlDays ?? kb.ttlFor(vol),
      confidence: Math.round(Math.min(s.confidence, o.confidenceCap) * 100) / 100,
      sources: o.sources,
      contributors: o.contributors ?? [],
      supersedes: [],
      supersededBy: null,
      pinned: false,
      createdAt: now,
      l0: s.l0.trim().slice(0, 700),
      l1: s.l1.trim(),
      l2: s.l2.trim(),
      l3: '',
      file: '',
    };
    if (!o.save) return { status: 'done', card, persisted: false };
    const saved = await kb.saveCard(card, `kb: add ${card.id} (${o.origin})`);
    return { status: 'done', card: saved, persisted: true };
  }

  private sourceMeta(id: string): { project: string; type: string } {
    const r = this.kb.db.prepare('SELECT project, type FROM sources WHERE id = ?').get(id) as Row | undefined;
    return { project: r ? String(r.project) : 'shared', type: r ? String(r.type) : 'doc' };
  }

  // ---------------- S1: internal cards ----------------

  private async stepS1(q: string, cands: StoredCard[], project: string): Promise<ResearchResult | null> {
    const out = await this.synth('synth-s1', this.kb.settings.get('model_synth'), synthPrompt({ question: q, cards: cands }), []);
    if (!out?.sufficient || !out.l0.trim()) return null;
    const cited = [...new Set(out.citations.map((c) => /^C(\d+)$/.exec(c.ref)?.[1]).filter(Boolean).map((n) => cands[Number(n) - 1]).filter(Boolean))] as StoredCard[];
    if (!cited.length) return null;
    const scope = scopeOf([project, ...cited.map((c) => c.project)]);
    const r = await this.makeCard(q, out, {
      origin: 'internal',
      project: scope.project,
      save: scope.ok,
      sources: mergeSources(cited.map((c) => c.sources)),
      contributors: [...new Set(cited.flatMap((c) => c.contributors))],
      confidenceCap: Math.max(...cited.map((c) => c.confidence)),
    });
    return { ...r, step: 'S1' };
  }

  // ---------------- S2: repo / docs / web (RAG) ----------------

  private async stepS2(q: string, cands: StoredCard[], worker: Worker, project: string, onlySources = false): Promise<ResearchResult | null> {
    const kb = this.kb;
    const hits = await searchChunks(kb, q, worker.projects, kb.settings.get('s2_top_k'));
    if (!hits.length) return null;
    const ctx = buildContext(hits, kb.settings.get('s2_context_tokens'));
    const out = await this.synth('synth-s2', kb.settings.get('model_synth'), synthPrompt({ question: q, cards: onlySources ? [] : cands.slice(0, 3), sourcesContext: ctx.text }), []);
    if (!out?.sufficient || !out.l0.trim()) return null;

    const byLabel = new Map(ctx.refs.map((r) => [r.label, r]));
    const sources: Source[] = [];
    const cited: { project: string; type: string }[] = [];
    for (const c of out.citations) {
      const ref = byLabel.get(c.ref);
      if (!ref) continue;
      if (c.quote && !quoteAppears(c.quote, ref.text)) continue; // fabricated/paraphrased quote: not trusted
      sources.push({ source_id: ref.sourceId, path: ref.path, hash: ref.fileHash, ...(c.quote ? { quote: c.quote.slice(0, 300) } : {}) });
      cited.push(this.sourceMeta(ref.sourceId));
    }
    if (!sources.length) return null;
    const scope = scopeOf([project, ...cited.map((c) => c.project)]);
    const type = cited[0].type;
    const r = await this.makeCard(q, out, {
      origin: type === 'git' ? 'repo' : type === 'web' ? 'web' : 'doc',
      project: scope.project,
      save: scope.ok,
      sources,
      confidenceCap: 0.9,
    });
    return { ...r, step: 'S2' };
  }

  // ---------------- S3: ask workers ----------------

  private async synthProbe(q: string, project: string, answers: ProbeAnswer[]): Promise<ResearchResult | null> {
    const kb = this.kb;
    const extra = answers.map((a, i) => `[P${i + 1}] answer from worker "${a.worker}"\n${a.text}`).join('\n\n');
    const out = await this.synth('synth-s3', kb.settings.get('model_synth'), synthPrompt({ question: q, extra }), []);
    if (!out?.sufficient || !out.l0.trim()) return null;
    const r = await this.makeCard(q, out, {
      origin: 'worker_probe',
      project,
      save: true,
      sources: [],
      contributors: [...new Set(answers.map((a) => a.worker))],
      confidenceCap: 0.6,
      extraTags: ['unverified'],
    });
    return { ...r, step: 'S3' };
  }

  private async stepS3(q: string, worker: Worker, project: string, cands: StoredCard[], requestId?: number): Promise<ResearchResult | 'waiting' | null> {
    const kb = this.kb;
    if (!kb.settings.get('s3_enabled') || kb.negHit(s3NegKey(q, project))) return null;
    const probe = createProbe(kb, { question: q, asker: worker.name, project, requestId, related: cands });
    if (!probe) return null;
    const { answers, allAnswered } = await waitForAnswers(kb, probe.id, kb.settings.get('probe_wait_ms'));
    const good = answers.filter((a) => !a.noKnowledge);
    if (!good.length) {
      if (allAnswered) {
        kb.db.prepare("UPDATE probes SET status = 'closed' WHERE id = ?").run(probe.id);
        kb.negSet(s3NegKey(q, project), 's3', kb.settings.get('neg_cache_s3_min'));
        return null;
      }
      this.late.add(probe.id); // keep the probe open; a late answer is ingested in the background
      return 'waiting';
    }
    kb.db.prepare("UPDATE probes SET status = 'ingested' WHERE id = ?").run(probe.id);
    return this.synthProbe(q, project, good);
  }

  private async onLateAnswer(probeId: string): Promise<void> {
    if (!this.late.has(probeId)) return;
    const { answers } = getAnswers(this.kb, probeId);
    const good = answers.filter((a) => !a.noKnowledge);
    if (!good.length) return;
    this.late.delete(probeId);
    const kb = this.kb;
    const p = kb.db.prepare('SELECT * FROM probes WHERE id = ?').get(probeId) as Row | undefined;
    if (!p) return;
    kb.db.prepare("UPDATE probes SET status = 'ingested' WHERE id = ?").run(probeId);
    const res = await this.synthProbe(String(p.question), String(p.project), good);
    if (res?.card && p.request_id != null) {
      // a worker that already got a fallback answer can fetch this one with await_answer
      kb.events.emit('request:late', Number(p.request_id), res.card.id);
    }
  }

  // ---------------- S4: model knowledge / web ----------------

  private async stepS4(q: string, project: string): Promise<ResearchResult | null> {
    const kb = this.kb;
    if (!kb.settings.get('s4_enabled')) return null;
    const key = `s4:${project}:${hashQuestion(q)}`;
    if (kb.negHit(key)) return null;
    const web = kb.settings.get('s4_web');
    const out = await this.synth('synth-s4', kb.settings.get('model_research'), s4Prompt(q, web), web ? ['WebSearch', 'WebFetch'] : []);
    if (!out?.sufficient || !out.l0.trim()) {
      kb.negSet(key, 's4', kb.settings.get('neg_cache_s4_min'));
      return null;
    }
    const sources: Source[] = web ? out.citations.filter((c) => /^https?:\/\//.test(c.ref)).map((c) => ({ url: c.ref, ...(c.quote ? { quote: c.quote.slice(0, 300) } : {}) })) : [];
    const r = await this.makeCard(q, out, {
      origin: web ? 'web' : 'model_knowledge',
      project,
      save: true,
      sources,
      confidenceCap: 0.4,
      ttlDays: kb.settings.get('ttl_model_days'),
      volatility: 'fast',
      extraTags: ['unverified'],
    });
    return { ...r, step: 'S4' };
  }

  // ---------------- stale-while-revalidate ----------------

  /**
   * Re-run retrieval over the card's sources; if the answer is still supported, a new card supersedes the old one.
   * Only cards that came from indexed sources are refreshed (other kinds have no cheap way to verify).
   */
  async revalidate(cardId: string): Promise<'refreshed' | 'skipped' | 'failed'> {
    const kb = this.kb;
    const key = `reval:${cardId}`;
    if (this.revalidating.has(cardId) || kb.negHit(key)) return 'skipped';
    const old = getCard(kb, cardId, null);
    if (!old || old.supersededBy || !old.sources.some((s) => s.source_id)) return 'skipped';
    this.revalidating.add(cardId);
    kb.negSet(key, 'reval', 60);
    try {
      const sys = SYSTEM_WORKER(old.project === 'shared' ? [] : [old.project]);
      const res = await this.stepS2(old.questions[0], [], sys, old.project, true);
      if (!res?.card || res.persisted === false) return 'failed';
      const fresh = res.card;
      fresh.supersedes = [old.id];
      fresh.questions = [...new Set([...fresh.questions, ...old.questions])];
      fresh.contributors = old.contributors;
      await kb.saveCard(fresh);
      const oldFull = { ...old, file: String((kb.db.prepare('SELECT file FROM cards WHERE id = ?').get(old.id) as Row).file), l3: old.l3, supersededBy: fresh.id } as unknown as Card;
      await kb.saveCard(oldFull, `kb: refresh ${old.id} -> ${fresh.id}`);
      return 'refreshed';
    } catch (e) {
      if (e instanceof RateLimitError) return 'failed';
      return 'failed';
    } finally {
      this.revalidating.delete(cardId);
    }
  }
}
