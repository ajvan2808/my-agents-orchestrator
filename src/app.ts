import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { handleAdmin, isAdmin } from './admin';
import type { Config } from './config';
import { HttpError, bearer, readJson, send } from './http-util';
import { Kb } from './kb';
import { buildMcp } from './mcp';
import { getProfile, profileDto } from './profile';
import { answerProbe, pollProbes } from './probes';
import type { Runner } from './runner';
import { Service } from './service';
import type { Embedder } from './embed';

export interface App {
  server: http.Server;
  kb: Kb;
  service: Service;
  /** Initialise embedder bookkeeping and rebuild the card index from disk. */
  start(): Promise<number>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Tunnels and reverse proxies (ngrok, cloudflared, Caddy, nginx, Tailscale funnel) connect from localhost but add these headers. */
const FORWARDED = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip', 'cf-ray', 'x-real-ip', 'ngrok-trace-id'];

export function adminReachable(cfg: Config, req: http.IncomingMessage): boolean {
  if (cfg.adminFrom === 'any') return true;
  return LOOPBACK.has(req.socket.remoteAddress ?? '') && !FORWARDED.some((h) => req.headers[h] !== undefined);
}

let dashboardHtml: string | null = null;
const dashboard = () => (dashboardHtml ??= fs.readFileSync(fileURLToPath(new URL('./dashboard.html', import.meta.url)), 'utf8'));

export function createApp(cfg: Config, opts: { runner?: Runner; embedder?: Embedder } = {}): App {
  const kb = new Kb(cfg, opts);
  const service = new Service(kb);

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const p = url.pathname;

      if (p === '/healthz') return send(res, 200, { ok: true });

      // dashboard + admin API are for the operator on this machine; to anyone else (e.g. via a public tunnel) they do not exist
      if ((p === '/dashboard' || p === '/dashboard/' || p.startsWith('/admin/api')) && !adminReachable(cfg, req)) return send(res, 404, { error: 'not found' });

      if (p === '/dashboard' || p === '/dashboard/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return void res.end(dashboard());
      }

      if (p.startsWith('/admin/api')) {
        if (!cfg.adminToken) return send(res, 503, { error: 'admin API disabled: set KOA_ADMIN_TOKEN' });
        if (!isAdmin(kb, req)) return send(res, 401, { error: 'unauthorized' });
        return await handleAdmin(kb, service, req, res, url);
      }

      if (p !== '/mcp' && p !== '/profile' && !p.startsWith('/probe/')) return send(res, 404, { error: 'not found' });

      // everything below needs a worker token
      const token = bearer(req);
      const worker = token ? kb.workerByToken(token) : null;
      if (!worker) return send(res, 401, { error: 'unauthorized' });
      kb.lastSeen.set(worker.name, Date.now());

      // what this orchestrator is about and when workers should use it (worker token required)
      if (p === '/profile' && req.method === 'GET') return send(res, 200, profileDto(getProfile(kb)));

      if (p === '/probe/poll' && req.method === 'POST') {
        const body = ((await readJson(req)) ?? {}) as { wait_ms?: number };
        const wait = Math.min(Math.max(Number(body.wait_ms ?? 25_000), 0), 30_000);
        const aborted = { v: false };
        req.on('close', () => (aborted.v = true));
        return send(res, 200, { probes: await pollProbes(kb, worker, wait) });
      }

      if (p === '/probe/answer' && req.method === 'POST') {
        const b = ((await readJson(req)) ?? {}) as { probe_id?: string; answer?: string; no_knowledge?: boolean };
        if (!b.probe_id) throw new HttpError(400, 'probe_id required');
        const r = answerProbe(kb, worker, b.probe_id, { answer: b.answer, noKnowledge: b.no_knowledge });
        return send(res, r.ok ? 200 : 400, r);
      }

      if (p === '/mcp') {
        if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed (stateless MCP: POST only)' });
        // /mcp?project=<name> binds this connection to one project: retrieval and writes are limited to it (+ shared)
        const bound = url.searchParams.get('project') || undefined;
        if (bound && bound !== 'shared' && !worker.projects.includes(bound)) return send(res, 403, { error: `no access to project "${bound}"` });
        const body = await readJson(req);
        const mcp = buildMcp(service, worker, bound, getProfile(kb));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        return await transport.handleRequest(req, res, body);
      }

      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (res.headersSent) return;
      if (e instanceof HttpError) send(res, e.code, { error: e.message });
      else send(res, 500, { error: String(e instanceof Error ? e.message : e) });
    }
  };
  const server = (cfg.tlsCert && cfg.tlsKey
    ? https.createServer({ cert: fs.readFileSync(cfg.tlsCert), key: fs.readFileSync(cfg.tlsKey) }, handler)
    : http.createServer(handler)) as http.Server;

  return {
    server,
    kb,
    service,
    async start() {
      await kb.init();
      return kb.reindexAll();
    },
  };
}
