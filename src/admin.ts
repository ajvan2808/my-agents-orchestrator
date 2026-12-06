import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { Card } from './cards';
import { curateInbox, inboxFiles } from './curate';
import type { Row } from './db';
import { HttpError, bearer, readJson, readRaw, send } from './http-util';
import { MAX_UPLOAD_BYTES, deleteUpload, ingestUpload, listUploads, saveUpload } from './uploads';
import { hashToken } from './config';
import type { Kb } from './kb';
import { toCard } from './retrieve';
import { publishedUrls } from './network';
import { clearProfile, getProfile, profileDto, setProfile } from './profile';
import type { Service } from './service';
import { deleteSource, getSource, listSources, syncSource, upsertSource } from './sources';

const sha = (s: string) => createHash('sha256').update(s).digest();

export function isAdmin(kb: Kb, req: http.IncomingMessage): boolean {
  const tok = bearer(req);
  return !!kb.cfg.adminToken && !!tok && timingSafeEqual(sha(tok), sha(kb.cfg.adminToken));
}

function rowToCard(kb: Kb, id: string): Card | null {
  const r = kb.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Row | undefined;
  if (!r) return null;
  return { ...toCard(r), file: String(r.file) } as unknown as Card;
}

const num = (v: unknown, d: number) => (v === undefined ? d : Number(v));

function stats(kb: Kb, days: number) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const byTier = Object.fromEntries(
    (kb.db.prepare("SELECT tier, COUNT(*) c FROM requests_log WHERE ts >= ? AND status != 'pending' GROUP BY tier").all(since) as Row[]).map((r) => [String(r.tier), Number(r.c)]),
  );
  const total = Object.values(byTier).reduce((a, b) => a + b, 0);
  const answered = total - (byTier.MISS ?? 0) - (byTier.PENDING ?? 0);
  const cacheHits = (byTier.T0 ?? 0) + (byTier.T1 ?? 0);
  const delivered = Number((kb.db.prepare('SELECT COALESCE(SUM(tokens_out),0) s FROM requests_log WHERE ts >= ?').get(since) as Row).s);
  const baseline = kb.settings.get('baseline_tokens');
  const llm = kb.db
    .prepare('SELECT COUNT(*) calls, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(ok=0),0) failed FROM llm_calls WHERE ts >= ?')
    .get(since) as Row;
  const lat = (kb.db.prepare("SELECT tier, AVG(latency_ms) a FROM requests_log WHERE ts >= ? AND status = 'done' GROUP BY tier").all(since) as Row[]).map((r) => [String(r.tier), Math.round(Number(r.a))]);
  return {
    days,
    requests: total,
    by_tier: byTier,
    cache_hit_rate: total ? cacheHits / total : 0,
    answered_rate: total ? answered / total : 0,
    est_tokens_saved: Math.max(0, answered * baseline - delivered),
    est_tokens_saved_note: `ước tính = số câu đã trả lời × baseline_tokens (${baseline}) − token đã trả; baseline là giả định, chỉnh ở Settings`,
    avg_latency_ms: Object.fromEntries(lat),
    llm: { calls: Number(llm.calls), input_tokens: Number(llm.i), output_tokens: Number(llm.o), cost_usd: Number(llm.cost), failed: Number(llm.failed) },
    cards: Object.fromEntries((kb.db.prepare('SELECT origin, COUNT(*) c FROM cards WHERE superseded_by IS NULL GROUP BY origin').all() as Row[]).map((r) => [String(r.origin), Number(r.c)])),
    stale_cards: Number((kb.db.prepare('SELECT COUNT(*) c FROM card_flags').get() as Row).c),
    inbox: inboxFiles(kb).length,
    open_probes: Number((kb.db.prepare("SELECT COUNT(*) c FROM probes WHERE status = 'open'").get() as Row).c),
    sources: listSources(kb).length,
  };
}

/** Handles /admin/api/*. Caller has already checked the admin token. */
export async function handleAdmin(kb: Kb, svc: Service, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const parts = url.pathname.replace(/^\/admin\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [area, id, action] = parts;
  const m = req.method ?? 'GET';
  const rawBody = area === 'uploads' && m === 'PUT'; // file bytes, not JSON
  const body = !rawBody && (m === 'POST' || m === 'PUT') ? ((await readJson(req)) as Record<string, unknown> | undefined) ?? {} : {};
  const q = url.searchParams;

  switch (area) {
    case 'profile':
      if (m === 'GET') return send(res, 200, profileDto(getProfile(kb)));
      if (m === 'PUT') {
        try {
          return send(res, 200, profileDto(setProfile(kb, body)));
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      if (m === 'DELETE') {
        clearProfile(kb);
        return send(res, 200, { ok: true });
      }
      break;

    case 'uploads':
      if (!id && m === 'GET') return send(res, 200, listUploads(kb));
      try {
        if (!id && m === 'PUT') {
          const data = await readRaw(req, MAX_UPLOAD_BYTES);
          const row = await saveUpload(kb, q.get('name') ?? '', data, q.get('project') ?? 'shared');
          void ingestUpload(kb, row.id).catch(() => undefined); // the agent reads it in the background
          return send(res, 201, row);
        }
        if (id && action === 'ingest' && m === 'POST') {
          void ingestUpload(kb, id).catch(() => undefined);
          return send(res, 202, { started: true });
        }
        if (id && m === 'DELETE') return (await deleteUpload(kb, id)) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'not found' });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
      break;

    case 'network':
      return send(res, 200, { mode: kb.cfg.mode, host: kb.cfg.host, port: kb.cfg.port, tls: !!(kb.cfg.tlsCert && kb.cfg.tlsKey), urls: publishedUrls(kb.cfg), projects: (kb.db.prepare("SELECT project FROM cards UNION SELECT project FROM sources").all() as Row[]).map((r) => String(r.project)).filter((p) => p && p !== 'shared') });

    case 'stats':
      return send(res, 200, stats(kb, num(q.get('days') ?? undefined, 7)));

    case 'settings':
      if (m === 'GET') return send(res, 200, kb.settings.all());
      if (m === 'PUT') {
        try {
          return send(res, 200, kb.settings.setMany(body));
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      break;

    case 'sources':
      if (!id && m === 'GET') return send(res, 200, listSources(kb));
      try {
        if (!id && m === 'POST') {
          return send(res, 201, upsertSource(kb, { id: String(body.id), type: body.type as 'git', location: String(body.location ?? ''), project: body.project as string | undefined, enabled: body.enabled as boolean | undefined, allow: body.allow as string[] | undefined, refreshMin: body.refresh_min as number | undefined, maxPages: body.max_pages as number | undefined }));
        }
        if (id && m === 'GET') {
          const s = getSource(kb, id);
          return s ? send(res, 200, s) : send(res, 404, { error: 'not found' });
        }
        if (id && m === 'PUT') {
          const cur = getSource(kb, id);
          if (!cur) return send(res, 404, { error: 'not found' });
          return send(res, 200, upsertSource(kb, { id, type: (body.type as 'git') ?? cur.type, location: String(body.location ?? cur.location), project: body.project as string | undefined, enabled: body.enabled as boolean | undefined, allow: body.allow as string[] | undefined, refreshMin: body.refresh_min as number | undefined, maxPages: body.max_pages as number | undefined }));
        }
        if (id && m === 'DELETE') {
          await deleteSource(kb, id);
          return send(res, 200, { ok: true });
        }
        if (id && action === 'sync' && m === 'POST') {
          if (!getSource(kb, id)) return send(res, 404, { error: 'not found' });
          if (q.get('wait') === '1') return send(res, 200, await syncSource(kb, id));
          void syncSource(kb, id).catch(() => undefined);
          return send(res, 202, { started: true });
        }
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      break;

    case 'cards': {
      if (!id && m === 'GET') {
        const like = `%${(q.get('q') ?? '').toLowerCase()}%`;
        const limit = Math.min(num(q.get('limit') ?? undefined, 50), 200);
        const sup = q.get('include_superseded') === '1' ? '' : 'AND c.superseded_by IS NULL';
        const rows = kb.db
          .prepare(
            `SELECT c.*, f.reason AS flag FROM cards c LEFT JOIN card_flags f ON f.card_id = c.id
             WHERE (LOWER(c.questions) LIKE ? OR LOWER(c.l0) LIKE ? OR LOWER(c.tags) LIKE ?) ${sup} ORDER BY c.created_at DESC, c.id LIMIT ?`,
          )
          .all(like, like, like, limit) as Row[];
        return send(res, 200, rows.map((r) => ({ id: r.id, project: r.project, origin: r.origin, confidence: r.confidence, verified_at: r.verified_at, question: JSON.parse(String(r.questions))[0], l0: String(r.l0).slice(0, 200), superseded_by: r.superseded_by, pinned: r.pinned === 1, flag: r.flag ?? null })));
      }
      if (id && m === 'GET') {
        const c = rowToCard(kb, id);
        return c ? send(res, 200, c) : send(res, 404, { error: 'not found' });
      }
      if (id && m === 'PUT') {
        const c = rowToCard(kb, id);
        if (!c) return send(res, 404, { error: 'not found' });
        const next: Card = { ...c };
        for (const k of ['l0', 'l1', 'l2'] as const) if (typeof body[k] === 'string') next[k] = (body[k] as string).trim();
        if (!next.l0) throw new HttpError(400, 'l0 must not be empty');
        if (Array.isArray(body.questions) && body.questions.length) next.questions = body.questions.map(String);
        if (Array.isArray(body.tags)) next.tags = body.tags.map(String);
        if (typeof body.confidence === 'number') next.confidence = Math.min(1, Math.max(0, body.confidence));
        if (typeof body.pinned === 'boolean') next.pinned = body.pinned;
        if (typeof body.project === 'string' && body.project) next.project = body.project;
        if (typeof body.ttl_days === 'number') next.ttlDays = body.ttl_days;
        if (body.reverify === true) next.verifiedAt = new Date().toISOString();
        const saved = await kb.saveCard(next, `kb: edit ${id} via dashboard`);
        if (body.reverify === true) kb.db.prepare('DELETE FROM card_flags WHERE card_id = ?').run(id);
        return send(res, 200, saved);
      }
      if (id && m === 'DELETE') {
        const c = rowToCard(kb, id);
        if (!c) return send(res, 404, { error: 'not found' });
        fs.mkdirSync(path.join(kb.cfg.root, 'archive'), { recursive: true });
        if (fs.existsSync(c.file)) fs.renameSync(c.file, path.join(kb.cfg.root, 'archive', `${id}.md`));
        kb.db.prepare('DELETE FROM cards WHERE id = ?').run(id);
        kb.db.prepare('DELETE FROM card_q WHERE card_id = ?').run(id);
        kb.db.prepare('DELETE FROM cards_fts WHERE card_id = ?').run(id);
        kb.db.prepare('DELETE FROM card_flags WHERE card_id = ?').run(id);
        kb.vec.del('card', id);
        kb.gitCommit(`kb: archive ${id}`);
        return send(res, 200, { ok: true });
      }
      break;
    }

    case 'workers':
      if (!id && m === 'GET') {
        const rows = kb.db.prepare('SELECT name, projects, created, revoked FROM workers ORDER BY name').all() as Row[];
        return send(res, 200, [
          ...[...kb.cfg.tokens.values()].map((w) => ({ name: w.name, projects: w.projects, source: 'env', revoked: false, last_poll: kb.lastPoll.get(w.name) ? new Date(kb.lastPoll.get(w.name)!).toISOString() : null, last_seen: kb.lastSeen.get(w.name) ? new Date(kb.lastSeen.get(w.name)!).toISOString() : null })),
          ...rows.map((r) => ({ name: r.name, projects: JSON.parse(String(r.projects)), source: 'dashboard', created: r.created, revoked: Number(r.revoked) === 1, last_poll: kb.lastPoll.get(String(r.name)) ? new Date(kb.lastPoll.get(String(r.name))!).toISOString() : null, last_seen: kb.lastSeen.get(String(r.name)) ? new Date(kb.lastSeen.get(String(r.name))!).toISOString() : null })),
        ]);
      }
      if (!id && m === 'POST') {
        const name = String(body.name ?? '');
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new HttpError(400, 'name must match [A-Za-z0-9_.-]{1,40}');
        if (kb.allWorkers().some((w) => w.name === name) || kb.db.prepare('SELECT 1 FROM workers WHERE name = ?').get(name)) throw new HttpError(409, 'worker already exists');
        const projects = Array.isArray(body.projects) ? body.projects.map(String) : [];
        const token = `koa_${randomBytes(24).toString('base64url')}`;
        kb.db.prepare('INSERT INTO workers (name, token_hash, projects, created) VALUES (?,?,?,?)').run(name, hashToken(token), JSON.stringify(projects), new Date().toISOString());
        return send(res, 201, { name, projects, token, note: 'Token chỉ hiển thị một lần.' });
      }
      if (id && m === 'DELETE') {
        const r = kb.db.prepare('UPDATE workers SET revoked = 1 WHERE name = ?').run(id);
        return send(res, r.changes ? 200 : 404, r.changes ? { ok: true } : { error: 'not found (env-defined workers cannot be revoked here)' });
      }
      break;

    case 'requests':
      return send(res, 200, kb.db.prepare('SELECT id, ts, worker, question, tier, card_id, latency_ms, tokens_out, status, trace FROM requests_log ORDER BY id DESC LIMIT ?').all(Math.min(num(q.get('limit') ?? undefined, 50), 500)));

    case 'inbox':
      return send(res, 200, inboxFiles(kb));

    case 'curate':
      if (m === 'POST') return send(res, 200, await curateInbox(kb));
      break;

    case 'probes':
      return send(res, 200, kb.db.prepare('SELECT p.*, (SELECT COUNT(*) FROM probe_answers a WHERE a.probe_id = p.id AND a.no_knowledge = 0) AS answers FROM probes p ORDER BY created DESC LIMIT 50').all());

    case 'reindex':
      if (m === 'POST') return send(res, 200, { cards: await kb.reindexAll() });
      break;

    case 'llm':
      return send(res, 200, kb.db.prepare('SELECT * FROM llm_calls ORDER BY id DESC LIMIT 50').all());
  }
  send(res, 404, { error: 'unknown admin endpoint' });
}
