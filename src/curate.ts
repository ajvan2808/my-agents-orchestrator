import fs from 'node:fs';
import path from 'node:path';
import { type Card, newCardId } from './cards';
import type { Kb } from './kb';
import { CurateSchema, SYSTEM, BadLlmOutput, curatePrompt, parseWith } from './prompts';
import { candidates, getCard } from './retrieve';
import { RateLimitError } from './runner';
import { redactSecrets } from './secrets';

export interface CurateStats {
  processed: number;
  created: number;
  merged: number;
  discarded: number;
  failed: number;
  redacted: number;
  remaining: number;
}

interface InboxItem {
  id: string;
  ts: string;
  worker: string;
  question: string;
  result: string;
  sources?: string[];
  project?: string;
  attempts?: number;
}

const MAX_ATTEMPTS = 3;
const busy = new WeakSet<Kb>();

export const inboxFiles = (kb: Kb): string[] =>
  fs.existsSync(kb.cfg.inboxDir)
    ? fs.readdirSync(kb.cfg.inboxDir).filter((f) => f.endsWith('.json')).sort()
    : [];

function archive(kb: Kb, file: string, dir: 'processed' | 'failed', extra: Record<string, unknown>): void {
  const from = path.join(kb.cfg.inboxDir, file);
  const to = path.join(kb.cfg.inboxDir, dir);
  fs.mkdirSync(to, { recursive: true });
  const rec = JSON.parse(fs.readFileSync(from, 'utf8'));
  fs.writeFileSync(path.join(to, file), JSON.stringify({ ...rec, ...extra }, null, 2));
  fs.rmSync(from);
}

function bumpAttempts(kb: Kb, file: string, item: InboxItem, why: string): 'retry' | 'failed' {
  const attempts = (item.attempts ?? 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    archive(kb, file, 'failed', { attempts, failure: why });
    return 'failed';
  }
  fs.writeFileSync(path.join(kb.cfg.inboxDir, file), JSON.stringify({ ...item, attempts }, null, 2));
  return 'retry';
}

/** Turn inbox submissions into cards: redact secrets, let the LLM decide create / merge / discard, write cards (the LLM never touches files). */
export async function curateInbox(kb: Kb): Promise<CurateStats> {
  const stats: CurateStats = { processed: 0, created: 0, merged: 0, discarded: 0, failed: 0, redacted: 0, remaining: 0 };
  if (busy.has(kb)) return stats;
  busy.add(kb);
  try {
    // 1. load + sanitize
    const items: { file: string; item: InboxItem }[] = [];
    for (const file of inboxFiles(kb)) {
      let item: InboxItem;
      try {
        item = JSON.parse(fs.readFileSync(path.join(kb.cfg.inboxDir, file), 'utf8'));
      } catch {
        archive(kb, file, 'failed', { failure: 'unreadable JSON' });
        stats.failed++;
        continue;
      }
      const scans = [redactSecrets(item.question), redactSecrets(item.result), ...(item.sources ?? []).map(redactSecrets)];
      if (scans.some((s) => s.fatal)) {
        archive(kb, file, 'processed', { decision: 'discard', reason: 'contains private key material' });
        stats.discarded++;
        stats.processed++;
        continue;
      }
      if (scans.some((s) => s.found.length)) stats.redacted++;
      item = { ...item, question: scans[0].text, result: scans[1].text, sources: scans.slice(2).map((s) => s.text) };
      items.push({ file, item });
    }

    // 2. batches
    const size = Math.max(1, kb.settings.get('curate_batch'));
    for (let i = 0; i < items.length; i += size) {
      const batch = items.slice(i, i + size);
      const near = new Map<string, Awaited<ReturnType<typeof candidates>>>();
      for (const { item } of batch) near.set(item.id, await candidates(kb, `${item.question} ${item.result.slice(0, 200)}`, item.project ? [item.project] : [], 3));

      let decisions;
      try {
        const res = await kb.llm.run({
          purpose: 'curate',
          prompt: curatePrompt(batch.map((b) => ({ id: b.item.id, worker: b.item.worker, question: b.item.question, result: b.item.result, sources: b.item.sources })), near),
          system: SYSTEM,
          model: kb.settings.get('model_curate') || undefined,
          tools: [],
          timeoutMs: kb.settings.get('cli_timeout_ms') * 2,
        });
        decisions = parseWith(CurateSchema, res.text).decisions;
      } catch (e) {
        if (e instanceof RateLimitError) break; // leave everything for the next run
        for (const b of batch) if (bumpAttempts(kb, b.file, b.item, String(e instanceof Error ? e.message : e)) === 'failed') stats.failed++;
        if (!(e instanceof BadLlmOutput)) break;
        continue;
      }

      for (const { file, item } of batch) {
        const d = decisions.find((x) => x.id === item.id);
        if (!d) {
          if (bumpAttempts(kb, file, item, 'no decision returned') === 'failed') stats.failed++;
          continue;
        }
        if (d.action === 'discard' || !d.card) {
          archive(kb, file, 'processed', { decision: 'discard', reason: d.reason });
          stats.discarded++;
          stats.processed++;
          continue;
        }
        const target = d.action === 'merge' && d.merge_into ? getCard(kb, d.merge_into, null) : null;
        const submitted = !item.project || item.project === 'shared' ? 'shared' : item.project;
        const now = new Date().toISOString();
        const vol = d.card.volatility;
        const card: Card = {
          id: newCardId(),
          questions: [...new Set([...(target?.questions ?? []), item.question, ...d.card.questions])].slice(0, 8),
          tags: [...new Set([...(target?.tags ?? []), ...d.card.tags.map((t) => t.toLowerCase())])].slice(0, 10),
          project: target && !target.supersededBy ? target.project : submitted,
          origin: 'worker_result',
          volatility: vol,
          verifiedAt: now,
          ttlDays: kb.ttlFor(vol),
          confidence: Math.min(d.card.confidence, 0.6),
          sources: [
            ...(target?.sources ?? []),
            ...(item.sources ?? []).filter(Boolean).map((s) => (/^https?:\/\//.test(s) ? { url: s } : { path: s })),
          ],
          contributors: [...new Set([...(target?.contributors ?? []), item.worker])],
          supersedes: target && !target.supersededBy ? [target.id] : [],
          supersededBy: null,
          pinned: false,
          createdAt: now,
          l0: d.card.l0.trim().slice(0, 700),
          l1: d.card.l1.trim(),
          l2: d.card.l2.trim(),
          l3: '',
          file: '',
        };
        const saved = await kb.saveCard(card);
        if (target && !target.supersededBy) {
          const file0 = String((kb.db.prepare('SELECT file FROM cards WHERE id = ?').get(target.id) as { file: string }).file);
          await kb.saveCard({ ...(target as unknown as Card), file: file0, supersededBy: saved.id });
          stats.merged++;
        } else stats.created++;
        archive(kb, file, 'processed', { decision: target ? 'merge' : 'create', card: saved.id, reason: d.reason });
        stats.processed++;
      }
    }
    if (stats.created + stats.merged > 0) kb.gitCommit(`kb: curate ${stats.created} new, ${stats.merged} merged`);
    stats.remaining = inboxFiles(kb).length;
    return stats;
  } finally {
    busy.delete(kb);
  }
}
