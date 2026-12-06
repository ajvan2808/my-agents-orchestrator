import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MockRunner, bob, listen, sleep, synthReply, testApp, type TestEnv } from './helpers';

const ADMIN = 'admin-secret';

describe('admin API & dashboard', () => {
  let env: TestEnv;
  let srv: Awaited<ReturnType<typeof listen>>;
  const api = async (method: string, p: string, body?: unknown, token: string | null = ADMIN) => {
    const r = await fetch(`${srv.base}/admin/api/${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };

  before(async () => {
    env = await testApp({ admin: ADMIN, runner: new MockRunner(() => synthReply({ sufficient: false, l0: '' })) });
    env.app.kb.settings.setMany({ s3_enabled: false, s4_enabled: false });
    srv = await listen(env.app);
  });
  after(async () => {
    await srv.close();
    env.cleanup();
  });

  it('is closed without the admin token, and disabled when none is configured', async () => {
    assert.equal((await api('GET', 'stats', undefined, null)).status, 401);
    assert.equal((await api('GET', 'stats', undefined, 'wrong')).status, 401);
    assert.equal((await api('GET', 'stats', undefined, 'tok-bob')).status, 401, 'worker tokens are not admin tokens');
    const plain = await testApp();
    const s = await listen(plain.app);
    assert.equal((await fetch(`${s.base}/admin/api/stats`)).status, 503);
    await s.close();
    plain.cleanup();
  });

  it('serves the dashboard page without needing a token (it asks for one)', async () => {
    const r = await fetch(`${srv.base}/dashboard`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await r.text(), /KOA Dashboard/);
  });

  it('stats reflect traffic and carry the saved-token estimate with its caveat', async () => {
    await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, bob);
    await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, bob);
    await env.app.service.ask({ question: 'Cách nấu phở bò ngon nhất' }, bob);
    const { body } = await api('GET', 'stats?days=1');
    assert.equal(body.requests, 3);
    assert.equal(body.by_tier.T0, 2);
    assert.equal(body.by_tier.MISS, 1);
    assert.ok(Math.abs(body.cache_hit_rate - 2 / 3) < 1e-9);
    assert.ok(body.est_tokens_saved > 0);
    assert.match(body.est_tokens_saved_note, /ước tính/);
  });

  it('settings: read, update, and reject bad input', async () => {
    assert.equal((await api('GET', 'settings')).body.probe_max_tokens, 300);
    assert.equal((await api('PUT', 'settings', { probe_max_tokens: 150, s4_web: true })).body.probe_max_tokens, 150);
    assert.equal(env.app.kb.settings.get('s4_web'), true);
    assert.equal((await api('PUT', 'settings', { nope: 1 })).status, 400);
    assert.equal((await api('PUT', 'settings', { probe_max_tokens: 'many' })).status, 400);
    assert.equal((await api('PUT', 'settings', { probe_max_tokens: -5 })).status, 400);
    await api('PUT', 'settings', { probe_max_tokens: 300, s4_web: false });
  });

  it('workers: create (token shown once), authenticate, revoke', async () => {
    assert.equal((await api('POST', 'workers', { name: 'bad name!' })).status, 400);
    const created = await api('POST', 'workers', { name: 'dana', projects: ['alpha'] });
    assert.equal(created.status, 201);
    const token = created.body.token as string;
    assert.match(token, /^koa_/);
    assert.equal((await api('POST', 'workers', { name: 'dana' })).status, 409);
    assert.equal((await api('POST', 'workers', { name: 'alice' })).status, 409, 'cannot shadow an env worker');

    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const out = (await client.callTool({ name: 'ask', arguments: { question: 'Cấu hình dự án bí mật của team Alpha' } })) as { content: { text: string }[] };
    assert.match(out.content[0].text, /kb_0004/, 'dana has project alpha');
    await client.close();

    const listed = (await api('GET', 'workers')).body as { name: string; revoked: boolean }[];
    assert.ok(listed.some((w) => w.name === 'dana'));
    assert.equal((await api('DELETE', 'workers/dana')).status, 200);
    const after = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(after.status, 401, 'revoked token no longer works');
    assert.equal((await api('DELETE', 'workers/alice')).status, 404, 'env workers are not revocable here');
  });

  it('workers: an env-configured legacy kbw_ token still authenticates', async () => {
    const legacy = await testApp({ tokens: 'legacy:kbw_legacy_token_0123456789:alpha' });
    const s = await listen(legacy.app);
    try {
      assert.equal((await fetch(`${s.base}/profile`, { headers: { Authorization: 'Bearer kbw_legacy_token_0123456789' } })).status, 200);
      assert.equal((await fetch(`${s.base}/profile`, { headers: { Authorization: 'Bearer kbw_wrong_token' } })).status, 401);
    } finally {
      await s.close();
      legacy.cleanup();
    }
  });

  it('sources: CRUD and synchronous sync', async () => {
    const dir = path.join(env.tmp, 'srcdir');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'x.md'), '# X\n\nHello from the dashboard source.\n');
    assert.equal((await api('POST', 'sources', { id: 'BAD ID', type: 'dir', location: dir })).status, 400);
    assert.equal((await api('POST', 'sources', { id: 'dash', type: 'dir', location: dir })).status, 201);
    const sync = await api('POST', 'sources/dash/sync?wait=1');
    assert.equal(sync.status, 200);
    assert.equal(sync.body.files, 1);
    assert.equal((await api('PUT', 'sources/dash', { enabled: false })).body.enabled, false);
    assert.equal((await api('GET', 'sources')).body.length, 1);
    assert.equal((await api('POST', 'sources/missing/sync')).status, 404);
    assert.equal((await api('DELETE', 'sources/dash')).status, 200);
    assert.equal((await api('GET', 'sources')).body.length, 0);
  });

  it('cards: list, edit, pin, re-verify, archive', async () => {
    const list = (await api('GET', 'cards?q=orchestrator')).body as { id: string }[];
    assert.ok(list.some((c) => c.id === 'kb_0001'));
    const one = await api('GET', 'cards/kb_0001');
    assert.equal(one.body.id, 'kb_0001');

    assert.equal((await api('PUT', 'cards/kb_0001', { l0: '   ' })).status, 400);
    const edited = await api('PUT', 'cards/kb_0001', { l0: 'Đã chỉnh sửa trên dashboard.', pinned: true, confidence: 1 });
    assert.equal(edited.status, 200);
    const r = await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, bob);
    assert.equal(r.answer, 'Đã chỉnh sửa trên dashboard.');
    assert.equal(r.freshness, 'fresh', 'pinned cards are always fresh');
    assert.match(fs.readFileSync(one.body.file, 'utf8'), /pinned: true/);

    env.app.kb.db.prepare("INSERT INTO card_flags (card_id, reason, ts) VALUES ('kb_0002', 'test', 'now')").run();
    await api('PUT', 'cards/kb_0002', { reverify: true });
    assert.equal(env.app.kb.db.prepare("SELECT 1 FROM card_flags WHERE card_id = 'kb_0002'").get(), undefined, 're-verify clears the stale flag');

    assert.equal((await api('DELETE', 'cards/kb_0003')).status, 200);
    assert.ok(fs.existsSync(path.join(env.root, 'archive', 'kb_0003.md')), 'archived, not destroyed');
    assert.equal((await api('GET', 'cards/kb_0003')).status, 404);
    assert.equal((await env.app.service.ask({ question: 'Thứ tự ưu tiên nguồn research là gì?' }, bob)).status, 'miss');
    assert.equal((await api('POST', 'reindex')).status, 200);
  });

  it('requests, inbox, probes and llm views respond', async () => {
    assert.ok(Array.isArray((await api('GET', 'requests?limit=5')).body));
    assert.ok(Array.isArray((await api('GET', 'inbox')).body));
    assert.ok(Array.isArray((await api('GET', 'probes')).body));
    assert.ok(Array.isArray((await api('GET', 'llm')).body));
    assert.equal((await api('GET', 'nonsense')).status, 404);
  });
});

describe('admin access is limited to this machine by default', () => {
  it('hides the dashboard and admin API from anything that came through a tunnel or proxy, but not worker endpoints', async () => {
    const env = await testApp({ admin: ADMIN });
    const srv = await listen(env.app);
    const hit = (p: string, headers: Record<string, string> = {}, method = 'GET') => fetch(`${srv.base}${p}`, { method, headers });
    try {
      const adm = { Authorization: `Bearer ${ADMIN}` };
      assert.equal((await hit('/admin/api/stats', adm)).status, 200, 'direct from loopback works');
      assert.equal((await hit('/dashboard')).status, 200);
      for (const h of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'ngrok-trace-id']) {
        assert.equal((await hit('/admin/api/stats', { ...adm, [h]: '203.0.113.9' })).status, 404, `admin hidden when ${h} is present, even with the right token`);
        assert.equal((await hit('/dashboard', { [h]: '203.0.113.9' })).status, 404, `dashboard hidden when ${h} is present`);
      }
      // worker-facing endpoints still work through a tunnel (they need a worker token)
      assert.equal((await hit('/healthz', { 'x-forwarded-for': '203.0.113.9' })).status, 200);
      assert.equal((await hit('/mcp', { 'x-forwarded-for': '203.0.113.9', Authorization: 'Bearer nope' }, 'POST')).status, 401);
      assert.equal((await hit('/probe/poll', { 'x-forwarded-for': '203.0.113.9' }, 'POST')).status, 401);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('KOA_ADMIN_FROM=any restores access through a proxy (for a trusted LAN)', async () => {
    const env = await testApp({ admin: ADMIN });
    (env.app.kb.cfg as { adminFrom: string }).adminFrom = 'any';
    const srv = await listen(env.app);
    try {
      assert.equal((await fetch(`${srv.base}/admin/api/stats`, { headers: { Authorization: `Bearer ${ADMIN}`, 'x-forwarded-for': '10.0.0.5' } })).status, 200);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});

describe('probe endpoints over HTTP (what the laptop responder uses)', () => {
  it('long-poll delivers a probe, the answer endpoint accepts it once, and an S3 card results', async () => {
    const runner = new MockRunner((req) => (req.purpose === 'synth-s3' ? synthReply({ l0: 'Hỏi bên IT qua kênh #it-help.', citations: [{ ref: 'P1' }] }) : synthReply({ sufficient: false, l0: '' })));
    const env = await testApp({ runner });
    env.app.kb.settings.setMany({ s4_enabled: false, probe_wait_ms: 5000 });
    const srv = await listen(env.app);
    const post = (p: string, token: string | null, body: unknown) => fetch(`${srv.base}${p}`, { method: 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      assert.equal((await post('/probe/poll', null, {})).status, 401);

      const poll = post('/probe/poll', 'tok-bob', { wait_ms: 5000 }).then((r) => r.json() as Promise<{ probes: { id: string; question: string; max_tokens: number }[] }>);
      await sleep(50);
      const asking = env.app.service.ask({ question: 'Ai phụ trách cấp tài khoản email mới' }, { name: 'alice', projects: ['alpha'] });
      const { probes } = await poll;
      assert.equal(probes.length, 1);
      assert.match(probes[0].question, /tài khoản email/);

      assert.equal((await post('/probe/answer', 'tok-alice', { probe_id: probes[0].id, answer: 'tôi đoán' })).status, 400, 'alice is the asker, not a target');
      const ok = await post('/probe/answer', 'tok-bob', { probe_id: probes[0].id, answer: 'Hỏi bên IT qua kênh #it-help.' });
      assert.equal(ok.status, 200);
      assert.equal((await post('/probe/answer', 'tok-bob', { probe_id: probes[0].id, answer: 'lần hai' })).status, 400);
      assert.equal((await post('/probe/answer', 'tok-bob', {})).status, 400);

      const r = await asking;
      assert.equal(r.tier, 'S3');
      assert.match(r.answer!, /#it-help/);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});
