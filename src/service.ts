import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Worker } from './config';
import type { Row } from './db';
import type { Kb } from './kb';
import { type StoredCard, getCard, lookup } from './retrieve';
import { type ResearchResult, Researcher, type Trace } from './research';
import { RateLimitError } from './runner';
import type { Source } from './cards';

export interface AskInput {
  question: string;
  max_tokens?: number;
  depth?: number;
  project?: string;
}

export type Tier = 'T0' | 'T1' | 'S1' | 'S2' | 'S3' | 'S4' | 'MISS' | 'PENDING';

export interface AskResult {
  status: 'done' | 'miss' | 'pending';
  tier: Tier;
  request_id: number;
  answer: string | null;
  card_id?: string;
  confidence?: number;
  freshness?: 'fresh' | 'stale' | 'unknown';
  origin?: string;
  sources?: Source[];
  tokens_est: number;
  note?: string;
  /** How this answer was produced (reuse of an existing card vs fresh research). */
  reuse?: Trace;
}

export const approxTokens = (s: string) => Math.ceil(s.length / 4);

function clip(text: string, maxTokens: number): string {
  const maxChars = maxTokens * 4;
  return text.length <= maxChars ? text : text.slice(0, maxChars).trimEnd() + ' …';
}

function levelText(c: { l0: string; l1: string; l2: string }, depth: number): string {
  const parts = [c.l0];
  if (depth >= 1 && c.l1) parts.push(c.l1);
  if (depth >= 2 && c.l2) parts.push(c.l2);
  return parts.join('\n\n');
}

export class Service {
  readonly researcher: Researcher;

  constructor(private kb: Kb) {
    this.researcher = new Researcher(kb);
    // a probe answered after ask() already gave up: upgrade the stored request so await_answer can return it
    kb.events.on('request:late', (reqId: number, cardId: string) => {
      const row = this.kb.db.prepare('SELECT tier, status FROM requests_log WHERE id = ?').get(reqId) as Row | undefined;
      if (row && (String(row.status) === 'pending' || String(row.tier) === 'MISS')) {
        this.kb.db.prepare("UPDATE requests_log SET tier = 'S3', card_id = ?, status = 'done', result = ? WHERE id = ?").run(cardId, JSON.stringify({ card_id: cardId }), reqId);
        this.kb.events.emit('request:settled', reqId);
      }
    });
  }

  // ---------- request log ----------

  private insertRequest(w: Worker, q: string, tier: Tier, cardId: string | null, t0: number, tokensOut: number, status: string, trace?: Trace): number {
    const r = this.kb.db
      .prepare('INSERT INTO requests_log (ts, worker, question, tier, card_id, latency_ms, tokens_out, status, trace) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(new Date().toISOString(), w.name, q, tier, cardId, performance.now() - t0, tokensOut, status, trace ? JSON.stringify(trace) : null);
    return Number(r.lastInsertRowid);
  }

  private updateRequest(id: number, f: { tier: Tier; cardId?: string | null; tokens?: number; status: string; result?: unknown; t0?: number; trace?: Trace }): void {
    this.kb.db
      .prepare('UPDATE requests_log SET tier = ?, card_id = ?, tokens_out = ?, status = ?, result = ?, latency_ms = COALESCE(? , latency_ms), trace = COALESCE(?, trace) WHERE id = ?')
      .run(f.tier, f.cardId ?? null, f.tokens ?? 0, f.status, f.result === undefined ? null : JSON.stringify(f.result), f.t0 === undefined ? null : performance.now() - f.t0, f.trace ? JSON.stringify(f.trace) : null, id);
    this.kb.events.emit('request:settled', id);
  }

  // ---------- ask ----------

  async ask(input: AskInput, w: Worker): Promise<AskResult> {
    const kb = this.kb;
    const t0 = performance.now();
    const depth = Math.min(Math.max(input.depth ?? 0, 0), 2);
    const maxTokens = input.max_tokens ?? 400;

    const hit = await lookup(kb, input.question, w.projects, kb.settings.get('t1_direct') || !kb.settings.get('agent_search'));
    if (hit) {
      const answer = clip(levelText(hit.card, depth), maxTokens);
      const tokens = approxTokens(answer);
      const trace: Trace = { reuse: hit.tier === 'T0' ? 'exact' : 'similar', cards: [hit.card.id] };
      const id = this.insertRequest(w, input.question, hit.tier, hit.card.id, t0, tokens, 'done', trace);
      if (hit.freshness === 'stale') void this.researcher.revalidate(hit.card.id).catch(() => undefined);
      return { ...this.render(id, hit.tier, hit.card, answer, hit.freshness), reuse: trace };
    }

    const reqId = this.insertRequest(w, input.question, 'PENDING', null, t0, 0, 'pending');
    const p = this.researcher.run(input.question, w, input.project, reqId);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), kb.settings.get('research_timeout_ms'))));
    try {
      const r = await Promise.race([p, timeout]);
      clearTimeout(timer);
      if (r === 'timeout') {
        void p.then((res) => this.settle(reqId, res, t0)).catch((e) => this.fail(reqId, e, t0));
        return { status: 'pending', tier: 'PENDING', request_id: reqId, answer: null, tokens_est: 0, note: 'Đang research, chưa xong. Gọi await_answer(request_id) sau ít giây.' };
      }
      const settled = this.settle(reqId, r, t0);
      return this.renderResult(reqId, settled, depth, maxTokens, w);
    } catch (e) {
      clearTimeout(timer);
      return this.fail(reqId, e, t0);
    }
  }

  private settle(reqId: number, res: ResearchResult, t0: number): { res: ResearchResult } {
    if (res.status === 'unknown' && res.pendingProbe) return { res }; // stays 'pending' until a probe answer arrives or the probe expires
    if (res.status === 'done' && res.card) {
      const tier = (res.step ?? 'S1') as Tier;
      this.updateRequest(reqId, { tier, cardId: res.persisted === false ? null : res.card.id, tokens: approxTokens(res.card.l0), status: 'done', result: res.persisted === false ? { inline: res.card.l0 } : { card_id: res.card.id }, t0, trace: res.trace });
    } else this.updateRequest(reqId, { tier: 'MISS', status: 'done', t0, trace: res.trace });
    return { res };
  }

  private fail(reqId: number, e: unknown, t0: number): AskResult {
    if (e instanceof RateLimitError) {
      this.updateRequest(reqId, { tier: 'PENDING', status: 'rate_limited', t0 });
      return { status: 'pending', tier: 'PENDING', request_id: reqId, answer: null, tokens_est: 0, note: 'Orchestrator đang chạm hạn mức LLM; kho vẫn trả lời được các câu đã có. Thử lại sau vài phút bằng await_answer(request_id).' };
    }
    this.updateRequest(reqId, { tier: 'MISS', status: 'error', t0 });
    return { status: 'miss', tier: 'MISS', request_id: reqId, answer: null, tokens_est: 0, note: `Lỗi khi research: ${String(e instanceof Error ? e.message : e).slice(0, 200)}` };
  }

  /** A token without access to the projects that hold the knowledge can only ever miss: say so instead of a bare "not found". */
  private accessNote(w: Worker): string | undefined {
    const rows = this.kb.db.prepare("SELECT project FROM cards UNION SELECT project FROM sources").all() as Row[];
    const hidden = [...new Set(rows.map((r) => String(r.project)).filter((p) => p && p !== 'shared' && !w.projects.includes(p)))];
    if (!hidden.length) return undefined;
    return w.projects.length
      ? `Token "${w.name}" chỉ được xem project: ${w.projects.join(', ')}. Kho còn tri thức ở project khác mà token này không có quyền xem. Nếu đây là dự án của bạn, nhờ quản trị gán thêm project cho token.`
      : `Token "${w.name}" chưa được gán project nào nên chỉ thấy tri thức dùng chung (shared), trong khi tri thức của kho nằm ở project riêng. Nhờ quản trị tạo lại token với project của dự án (dashboard → Workers).`;
  }

  private renderResult(reqId: number, s: { res: ResearchResult }, depth: number, maxTokens: number, w?: Worker): AskResult {
    const { res } = s;
    if (res.status === 'unknown' && res.pendingProbe) {
      return { status: 'pending', tier: 'PENDING', request_id: reqId, answer: null, tokens_est: 0, note: 'Chưa có trong kho; đã hỏi đồng nghiệp và đang chờ. Gọi await_answer(request_id, wait_seconds) sau ít phút.' };
    }
    if (res.status !== 'done' || !res.card) return { status: 'miss', tier: 'MISS', request_id: reqId, answer: null, tokens_est: 0, reuse: res.trace, note: w ? this.accessNote(w) : undefined };
    const c = res.card;
    const answer = clip(levelText(c, depth), maxTokens);
    return {
      status: 'done',
      tier: (res.step ?? 'S1') as Tier,
      request_id: reqId,
      answer,
      card_id: res.persisted === false ? undefined : c.id,
      confidence: c.confidence,
      freshness: 'fresh',
      origin: c.origin,
      sources: c.sources,
      tokens_est: approxTokens(answer),
      reuse: res.trace,
    };
  }

  private render(reqId: number, tier: Tier, c: StoredCard, answer: string, freshness: AskResult['freshness']): AskResult {
    return { status: 'done', tier, request_id: reqId, answer, card_id: c.id, confidence: c.confidence, freshness, origin: c.origin, sources: c.sources, tokens_est: approxTokens(answer) };
  }

  /** Fetch the outcome of an earlier ask that returned `pending` (optionally waiting a few seconds). */
  async awaitAnswer(requestId: number, w: Worker, o: { depth?: number; max_tokens?: number; wait_ms?: number } = {}): Promise<AskResult> {
    const kb = this.kb;
    const load = () => kb.db.prepare('SELECT * FROM requests_log WHERE id = ? AND worker = ?').get(requestId, w.name) as Row | undefined;
    let row = load();
    if (!row) return { status: 'miss', tier: 'MISS', request_id: requestId, answer: null, tokens_est: 0, note: 'Không tìm thấy request này.' };
    const pendingNow = () => ['pending', 'rate_limited'].includes(String(row!.status));
    const waitMs = Math.min(o.wait_ms ?? 0, 25_000);
    if (pendingNow() && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          kb.events.off('request:settled', onSettled);
          resolve();
        };
        const onSettled = (id: number) => id === requestId && done();
        const timer = setTimeout(done, waitMs);
        kb.events.on('request:settled', onSettled);
      });
      row = load()!;
    }
    if (pendingNow()) return { status: 'pending', tier: 'PENDING', request_id: requestId, answer: null, tokens_est: 0, note: String(row.status) === 'rate_limited' ? 'Hạn mức LLM chưa phục hồi.' : 'Vẫn đang research.' };
    const parsed = row.result ? (JSON.parse(String(row.result)) as { card_id?: string; inline?: string }) : null;
    const depth = o.depth ?? 0;
    const maxTokens = o.max_tokens ?? 400;
    if (parsed?.card_id) {
      const c = getCard(kb, parsed.card_id, w.projects);
      if (c) {
        const answer = clip(levelText(c, depth), maxTokens);
        return { ...this.render(requestId, String(row.tier) as Tier, c, answer, 'fresh'), reuse: row.trace ? (JSON.parse(String(row.trace)) as Trace) : undefined };
      }
    }
    if (parsed?.inline) return { status: 'done', tier: String(row.tier) as Tier, request_id: requestId, answer: clip(parsed.inline, maxTokens), tokens_est: approxTokens(parsed.inline) };
    return { status: 'miss', tier: 'MISS', request_id: requestId, answer: null, tokens_est: 0 };
  }

  expand(cardId: string, level: number, w: Worker): { found: boolean; text: string } {
    const c = getCard(this.kb, cardId, w.projects);
    if (!c || c.supersededBy) {
      const sup = c?.supersededBy ? getCard(this.kb, c.supersededBy, w.projects) : null;
      if (!sup) return { found: false, text: '' };
      return this.expand(sup.id, level, w);
    }
    const lv = Math.min(Math.max(level, 1), 3);
    const text =
      lv === 1 ? c.l1 || c.l0 :
      lv === 2 ? c.l2 || c.l1 || c.l0 :
      c.l3 || c.sources.map((s) => s.url ?? (s.path ? `${s.source_id ?? ''}:${s.path}` : '')).filter(Boolean).join('\n') || c.l2 || c.l1 || c.l0;
    return { found: true, text };
  }

  /** Queue a worker result for curation. Secrets are redacted later, before any LLM sees it. */
  publishResult(input: { question: string; result: string; sources?: string[]; project?: string }, w: Worker): { id: string; project: string } {
    const project = input.project && w.projects.includes(input.project) ? input.project : 'shared';
    fs.mkdirSync(this.kb.cfg.inboxDir, { recursive: true });
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    const rec = { id, ts: new Date().toISOString(), worker: w.name, question: input.question.slice(0, 1000), result: input.result.slice(0, 20_000), sources: (input.sources ?? []).slice(0, 20), project };
    fs.writeFileSync(path.join(this.kb.cfg.inboxDir, `${id}.json`), JSON.stringify(rec, null, 2));
    return { id, project };
  }

  feedback(input: { request_id?: number; card_id?: string; useful: boolean; note?: string }, w: Worker): void {
    this.kb.db
      .prepare('INSERT INTO feedback (ts, worker, request_id, card_id, useful, note) VALUES (?,?,?,?,?,?)')
      .run(new Date().toISOString(), w.name, input.request_id ?? null, input.card_id ?? null, input.useful ? 1 : 0, input.note ?? null);
  }
}
