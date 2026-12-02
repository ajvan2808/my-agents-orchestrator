import { randomUUID } from 'node:crypto';
import { hashQuestion } from './cards';
import type { Worker } from './config';
import type { Row } from './db';
import type { Kb } from './kb';
import type { StoredCard } from './retrieve';

export const s3NegKey = (question: string, project: string) => `s3:${project}:${hashQuestion(question)}`;

export interface ProbeMsg {
  id: string;
  question: string;
  project: string;
  max_tokens: number;
  deadline: string;
}

export interface ProbeAnswer {
  worker: string;
  text: string;
  noKnowledge: boolean;
}

const RECENT_POLL_MS = 5 * 60_000;

/**
 * Pick who to ask: first workers who contributed the related cards (they likely know the topic),
 * then workers that recently polled (reachable). Never the asker; never someone without access to the project.
 * Returns null when nobody can be asked.
 */
export function createProbe(
  kb: Kb,
  o: { question: string; asker: string; project: string; requestId?: number; related: StoredCard[] },
): { id: string; targets: string[] } | null {
  const known = new Map(kb.allWorkers().map((w) => [w.name, w] as const));
  const eligible = (n: string) => {
    const w = known.get(n);
    return !!w && n !== o.asker && (o.project === 'shared' || w.projects.includes(o.project));
  };
  const order: string[] = [];
  for (const c of o.related) for (const n of c.contributors) order.push(n);
  const recent = [...kb.lastPoll.entries()].filter(([, t]) => Date.now() - t < RECENT_POLL_MS).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const targets = [...new Set([...order, ...recent])].filter(eligible).slice(0, Math.max(1, kb.settings.get('probe_max_workers')));
  // contributors that never polled cannot answer; keep only reachable ones unless nobody is reachable
  const reachable = targets.filter((n) => recent.includes(n));
  const chosen = reachable.length ? reachable : [];
  if (!chosen.length) return null;

  const id = randomUUID();
  const now = Date.now();
  kb.db
    .prepare('INSERT INTO probes (id, question, project, asker, created, deadline, max_tokens, request_id) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, o.question, o.project, o.asker, new Date(now).toISOString(), new Date(now + kb.settings.get('probe_deadline_ms')).toISOString(), kb.settings.get('probe_max_tokens'), o.requestId ?? null);
  const ins = kb.db.prepare('INSERT INTO probe_targets (probe_id, worker) VALUES (?, ?)');
  for (const t of chosen) ins.run(id, t);
  kb.events.emit('probe:new', id, chosen);
  return { id, targets: chosen };
}

function pending(kb: Kb, worker: string): ProbeMsg[] {
  const rows = kb.db
    .prepare(
      `SELECT p.* FROM probes p JOIN probe_targets t ON t.probe_id = p.id
       WHERE t.worker = ? AND t.delivered = 0 AND t.answered = 0 AND p.status = 'open' AND p.deadline > ?`,
    )
    .all(worker, new Date().toISOString()) as Row[];
  const mark = kb.db.prepare('UPDATE probe_targets SET delivered = 1 WHERE probe_id = ? AND worker = ?');
  for (const r of rows) mark.run(String(r.id), worker);
  return rows.map((r) => ({ id: String(r.id), question: String(r.question), project: String(r.project), max_tokens: Number(r.max_tokens), deadline: String(r.deadline) }));
}

/** Long-poll: returns as soon as a probe is addressed to this worker, or [] after waitMs. */
export async function pollProbes(kb: Kb, worker: Worker, waitMs: number): Promise<ProbeMsg[]> {
  kb.lastPoll.set(worker.name, Date.now());
  const first = pending(kb, worker.name);
  if (first.length || waitMs <= 0) return first;
  return new Promise<ProbeMsg[]>((resolve) => {
    const done = (v: ProbeMsg[]) => {
      clearTimeout(timer);
      kb.events.off('probe:new', onNew);
      resolve(v);
    };
    const onNew = (_id: string, targets: string[]) => {
      if (targets.includes(worker.name)) done(pending(kb, worker.name));
    };
    const timer = setTimeout(() => {
      kb.lastPoll.set(worker.name, Date.now());
      done([]);
    }, waitMs);
    kb.events.on('probe:new', onNew);
  });
}

export function answerProbe(
  kb: Kb,
  worker: Worker,
  probeId: string,
  a: { answer?: string; noKnowledge?: boolean },
): { ok: boolean; error?: string } {
  const p = kb.db.prepare('SELECT * FROM probes WHERE id = ?').get(probeId) as Row | undefined;
  const t = kb.db.prepare('SELECT answered FROM probe_targets WHERE probe_id = ? AND worker = ?').get(probeId, worker.name) as Row | undefined;
  if (!p || !t) return { ok: false, error: 'unknown probe' };
  if (Number(t.answered)) return { ok: false, error: 'already answered' };
  const no = !!a.noKnowledge || !(a.answer ?? '').trim();
  const text = no ? '' : (a.answer ?? '').trim().slice(0, Number(p.max_tokens) * 4);
  kb.db.prepare('INSERT INTO probe_answers (probe_id, worker, text, no_knowledge, ts) VALUES (?,?,?,?,?)').run(probeId, worker.name, text, no ? 1 : 0, new Date().toISOString());
  kb.db.prepare('UPDATE probe_targets SET answered = 1 WHERE probe_id = ? AND worker = ?').run(probeId, worker.name);
  kb.events.emit('probe:answer', probeId);
  return { ok: true };
}

export function getAnswers(kb: Kb, probeId: string): { answers: ProbeAnswer[]; allAnswered: boolean } {
  const rows = kb.db.prepare('SELECT worker, text, no_knowledge FROM probe_answers WHERE probe_id = ? ORDER BY id').all(probeId) as Row[];
  const open = kb.db.prepare('SELECT COUNT(*) c FROM probe_targets WHERE probe_id = ? AND answered = 0').get(probeId) as Row;
  return {
    answers: rows.map((r) => ({ worker: String(r.worker), text: String(r.text), noKnowledge: Number(r.no_knowledge) === 1 })),
    allAnswered: Number(open.c) === 0,
  };
}

/** Resolve when someone with knowledge answered, everyone answered, or the wait elapsed. */
export function waitForAnswers(kb: Kb, probeId: string, ms: number): Promise<{ answers: ProbeAnswer[]; allAnswered: boolean }> {
  const check = () => {
    const r = getAnswers(kb, probeId);
    return r.answers.some((a) => !a.noKnowledge) || r.allAnswered ? r : null;
  };
  const now = check();
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      kb.events.off('probe:answer', onAns);
      resolve(getAnswers(kb, probeId));
    };
    const onAns = (id: string) => {
      if (id === probeId && check()) done();
    };
    const timer = setTimeout(done, ms);
    kb.events.on('probe:answer', onAns);
  });
}

/** Close expired probes; if nobody knew anything, remember that for a while (negative cache). */
export function sweepProbes(kb: Kb): number {
  const rows = kb.db.prepare("SELECT * FROM probes WHERE status = 'open' AND deadline < ?").all(new Date().toISOString()) as Row[];
  for (const p of rows) {
    kb.db.prepare("UPDATE probes SET status = 'closed' WHERE id = ?").run(String(p.id));
    const { answers } = getAnswers(kb, String(p.id));
    if (!answers.some((a) => !a.noKnowledge)) {
      kb.negSet(s3NegKey(String(p.question), String(p.project)), 's3', kb.settings.get('neg_cache_s3_min'));
      // the asker was told "pending": nobody knew, so settle the request as a miss
      if (p.request_id != null) {
        const r = kb.db.prepare("UPDATE requests_log SET tier = 'MISS', status = 'done' WHERE id = ? AND status = 'pending'").run(Number(p.request_id));
        if (r.changes) kb.events.emit('request:settled', Number(p.request_id));
      }
    }
  }
  return rows.length;
}
