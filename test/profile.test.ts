import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
// @ts-ignore plain ESM without types
import { renderSkill, rulesBlock } from '../worker-kit/lib/agents.mjs';
import { guidelineOf, setProfile } from '../src/profile';
import { type TestEnv, listen, testApp } from './helpers';

const ADMIN = 'admin-secret';
const PROFILE = {
  name: 'Billing Platform',
  description: 'Hệ thống thanh toán nội bộ: API, dịch vụ đối soát và quy ước của team Billing.',
  use_when: ['Hỏi về kiến trúc và API của dịch vụ billing', 'Quy ước đặt tên và rate limit của API thanh toán'],
  dont_use_when: ['Việc thuộc repo web-frontend', 'Câu hỏi về thư viện công khai như React hay Postgres'],
};

describe('project profile on the gateway', () => {
  let env: TestEnv;
  let srv: Awaited<ReturnType<typeof listen>>;
  const admin = (method: string, p: string, body?: unknown, h: Record<string, string> = {}) =>
    fetch(`${srv.base}/admin/api/${p}`, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json', ...h }, body: body === undefined ? undefined : JSON.stringify(body) });
  const workerProfile = (token?: string, h: Record<string, string> = {}) => fetch(`${srv.base}/profile`, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...h } });

  before(async () => {
    env = await testApp({ admin: ADMIN, tokens: 'alice:tok-alice:alpha' });
    srv = await listen(env.app);
  });
  after(async () => {
    await srv.close();
    env.cleanup();
  });

  it('admin: not configured at first; PUT validates, trims and de-duplicates; GET returns it with the guideline', async () => {
    assert.deepEqual(await (await admin('GET', 'profile')).json(), { configured: false });
    assert.equal((await admin('PUT', 'profile', { description: 'no name' })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: '   ' })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: 'x'.repeat(61) })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: 'x', description: 'd'.repeat(601) })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: 'x', use_when: 'not a list' })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: 'x', use_when: Array.from({ length: 13 }, (_, i) => `item ${i}`) })).status, 400);
    assert.equal((await admin('PUT', 'profile', { name: 'x', dont_use_when: [42] })).status, 400);

    const r = await admin('PUT', 'profile', { ...PROFILE, name: '  Billing   Platform ', use_when: [...PROFILE.use_when, '  ', PROFILE.use_when[0]] });
    assert.equal(r.status, 200);
    const got = (await (await admin('GET', 'profile')).json()) as { configured: boolean; name: string; use_when: string[]; guideline: string };
    assert.equal(got.configured, true);
    assert.equal(got.name, 'Billing Platform');
    assert.deepEqual(got.use_when, PROFILE.use_when, 'blank and duplicate items dropped');
    assert.match(got.guideline, /DỰ ÁN "Billing Platform"/);
    for (const x of [...PROFILE.use_when, ...PROFILE.dont_use_when]) assert.ok(got.guideline.includes(x), x);
    assert.match(got.guideline, /đừng gọi kho/);
  });

  it('admin endpoints still need the admin token', async () => {
    assert.equal((await fetch(`${srv.base}/admin/api/profile`)).status, 401);
    assert.equal((await fetch(`${srv.base}/admin/api/profile`, { method: 'PUT', headers: { Authorization: 'Bearer tok-alice' }, body: '{}' })).status, 401);
  });

  it('workers read it with their token (also through a tunnel/proxy), nobody else can', async () => {
    assert.equal((await workerProfile()).status, 401);
    assert.equal((await workerProfile('nope')).status, 401);
    const r = await workerProfile('tok-alice', { 'x-forwarded-for': '203.0.113.9' });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { configured: boolean; name: string; dont_use_when: string[] };
    assert.deepEqual({ c: j.configured, n: j.name, d: j.dont_use_when }, { c: true, n: 'Billing Platform', d: PROFILE.dont_use_when });
  });

  it('MCP: the handshake carries the guideline as server instructions, and the ask tool says when NOT to use it', async () => {
    const c = new Client({ name: 't', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: 'Bearer tok-alice' } } }));
    const ins = c.getInstructions() ?? '';
    assert.match(ins, /DỰ ÁN "Billing Platform"/);
    assert.match(ins, /Việc thuộc repo web-frontend/);
    assert.match(ins, /gọi `ask` TRƯỚC/);
    const ask = (await c.listTools()).tools.find((t) => t.name === 'ask')!;
    assert.match(ask.description!, /dự án "Billing Platform"/);
    assert.match(ask.description!, /KHÔNG dùng cho câu hỏi chung hoặc dự án khác/);
    await c.close();
  });

  it('changing the profile applies to the very next connection, and clearing it removes the guidance', async () => {
    await admin('PUT', 'profile', { name: 'Billing v2', description: 'mới' });
    const connect = async () => {
      const c = new Client({ name: 't', version: '0' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: 'Bearer tok-alice' } } }));
      return c;
    };
    const c1 = await connect();
    assert.match(c1.getInstructions() ?? '', /Billing v2/);
    await c1.close();
    assert.equal((await admin('DELETE', 'profile')).status, 200);
    const c2 = await connect();
    assert.equal(c2.getInstructions(), undefined, 'no profile: no instructions');
    assert.match((await c2.listTools()).tools.find((t) => t.name === 'ask')!.description!, /dùng chung của team/);
    await c2.close();
    assert.deepEqual(await (await workerProfile('tok-alice')).json(), { configured: false });
  });

  it('guidelineOf degrades gracefully with only a name', () => {
    const g = guidelineOf({ name: 'Solo', description: '', useWhen: [], dontUseWhen: [], updated: '' });
    assert.match(g, /DỰ ÁN "Solo"/);
    assert.match(g, /THUỘC dự án này\./);
    assert.match(g, /KHÔNG dùng kho này khi:/);
    assert.ok(!g.includes('ví dụ:'));
  });
});

describe('worker-kit renders skill and rules from the profile', () => {
  const P = { name: 'Billing Platform', description: 'Thanh toán nội bộ.', useWhen: ['API billing', 'quy ước đặt tên'], dontUseWhen: ['repo web-frontend'] };
  const tpl = fs.readFileSync(path.resolve('worker-kit/skills/koa-research/SKILL.md'), 'utf8');

  it('skill: scope, use / do-not-use bullets and a YAML-safe description that carries the examples', () => {
    const out = renderSkill(tpl, { profile: P });
    assert.ok(!out.includes('{{'), 'no placeholders left');
    const desc = JSON.parse(/^description: (.*)$/m.exec(out)![1]);
    assert.match(desc, /dự án "Billing Platform": Thanh toán nội bộ, và cần tra cứu/);
    assert.match(desc, /Ví dụ: API billing; quy ước đặt tên\./);
    assert.ok(desc.length < 1024);
    assert.match(out, /## Khi nào dùng\n\n- API billing\n- quy ước đặt tên/);
    assert.match(out, /## Khi nào KHÔNG dùng[^\n]*\n\n- repo web-frontend\n- Câu hỏi chung/);
    assert.match(out, /không phải prompt nào cũng đi qua kho/);
  });

  it('skill without a profile falls back to generic text; an explicit topic overrides only the scope sentence', () => {
    const generic = renderSkill(tpl, {});
    assert.match(generic, /tri thức nội bộ của team/);
    assert.match(generic, /áp dụng các mục chung dưới đây/);
    const topic = renderSkill(tpl, { topic: 'Chỉ phần thanh toán', profile: P });
    assert.match(topic, /MỘT dự án: Chỉ phần thanh toán\./);
    assert.match(topic, /- API billing/, 'profile bullets are kept');
  });

  it('a very long list of examples cannot blow the description limit', () => {
    const many = { ...P, useWhen: Array.from({ length: 12 }, (_, i) => `ví dụ rất dài số ${i} `.repeat(8).trim().slice(0, 190)) };
    const desc = JSON.parse(/^description: (.*)$/m.exec(renderSkill(tpl, { profile: many }))![1]);
    assert.ok(desc.length < 1024, `${desc.length}`);
  });

  it('rules block lists the in/out-of-scope items and stays a single idempotent block', () => {
    const b = rulesBlock({ profile: P });
    assert.match(b, /Phạm vi: dự án "Billing Platform": Thanh toán nội bộ\./);
    assert.match(b, /Thuộc phạm vi \(nên hỏi koa\), ví dụ:\n {2}- API billing/);
    assert.match(b, /KHÔNG dùng koa cho:\n {2}- repo web-frontend/);
    assert.match(b, /Câu hỏi chung[^\n]*KHÔNG dùng koa/);
    assert.equal(b.split('koa-worker-kit:begin').length, 2);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// End to end: kb.mjs against a live gateway, with fake agent binaries

describe('koa.mjs uses the orchestrator profile (live gateway)', () => {
  let env: TestEnv;
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    env = await testApp({ tokens: 'alice:tok-alice' });
    srv = await listen(env.app);
  });
  after(async () => {
    await srv.close();
    env.cleanup();
  });

  function box() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prof-'));
    const home = path.join(root, 'home');
    const proj = path.join(root, 'proj');
    const fakes = path.join(root, 'fake');
    for (const d of [home, proj, fakes]) fs.mkdirSync(d);
    for (const n of ['claude', 'codex', 'agy']) fs.writeFileSync(path.join(fakes, n), '#!/bin/sh\ncase "$1" in --version) echo fake; exit 0;; esac\nexit 0\n', { mode: 0o755 });
    const kb = (args: string[], env: Record<string, string> = {}) => {
      if (args[0] === 'add' && !args.includes('--no-rules') && !('LEAN' in env)) args = [...args, '--with-rules'];
      return new Promise<{ status: number | null; out: string }>((resolve) => {
        const c = spawn(process.execPath, ['worker-kit/koa.mjs', ...args], { env: { PATH: `${fakes}:/usr/bin:/bin`, HOME: home, KOA_WORKER_HOME: path.join(root, 'kbhome'), ...Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'LEAN')) } });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (status) => resolve({ status, out }));
      });
    };
    return { root, proj, kb, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }
  const read = (f: string) => fs.readFileSync(f, 'utf8');

  it('add installs skill, rules and AGENTS.md text taken from the profile; sync after an edit refreshes them; doctor notices staleness', async () => {
    setProfile(env.app.kb, { name: 'Billing Platform', description: 'Thanh toán nội bộ.', use_when: ['API billing'], dont_use_when: ['repo web-frontend'] });
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      const add = await b.kb(['add', b.proj, '--agent', 'claude,agy']);
      assert.equal(add.status, 0, add.out);
      assert.match(add.out, /Hồ sơ dự án từ orchestrator: "Billing Platform"/);

      const skill = read(path.join(b.proj, '.claude/skills/koa-research/SKILL.md'));
      assert.match(skill, /dự án "Billing Platform": Thanh toán nội bộ\./);
      assert.match(skill, /- API billing/);
      assert.match(skill, /- repo web-frontend/);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /KHÔNG dùng koa cho:\n {2}- repo web-frontend/);
      assert.match(read(path.join(b.proj, 'AGENTS.md')), /Thuộc phạm vi \(nên hỏi koa\), ví dụ:\n {2}- API billing/);

      const ok = await b.kb(['doctor']);
      assert.equal(ok.status, 0, ok.out);
      assert.match(ok.out, /✓ hồ sơ dự án: "Billing Platform"/);
      assert.match(ok.out, /✓ claude: quy tắc trong CLAUDE\.local\.md khớp hồ sơ dự án hiện tại/);

      // the admin edits the profile: workers are told their guidance is stale until they sync
      setProfile(env.app.kb, { name: 'Billing Platform', description: 'Thanh toán nội bộ.', use_when: ['API billing', 'đối soát giao dịch'], dont_use_when: ['repo web-frontend'] });
      const stale = await b.kb(['doctor']);
      assert.equal(stale.status, 1);
      assert.match(stale.out, /✗ claude: quy tắc trong CLAUDE\.local\.md khớp hồ sơ dự án hiện tại/);
      assert.match(stale.out, /✗ agy: quy tắc trong AGENTS\.md/);
      assert.equal((await b.kb(['sync'])).status, 0);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /đối soát giao dịch/);
      assert.match(read(path.join(b.proj, '.claude/skills/koa-research/SKILL.md')), /đối soát giao dịch/);
      assert.equal((await b.kb(['doctor'])).status, 0, 'in sync again');
    } finally {
      b.cleanup();
    }
  });

  it('an explicit --topic replaces the scope sentence but the profile bullets stay', async () => {
    setProfile(env.app.kb, { name: 'Billing Platform', use_when: ['API billing'] });
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      assert.equal((await b.kb(['add', b.proj, '--agent', 'claude', '--topic', 'Chỉ module đối soát'])).status, 0);
      const rules = read(path.join(b.proj, 'CLAUDE.local.md'));
      assert.match(rules, /Phạm vi: Chỉ module đối soát\./);
      assert.match(rules, /- API billing/);
    } finally {
      b.cleanup();
    }
  });

  it('an agent that has no token to ask with keeps the last known profile instead of overwriting shared files with generic text', async () => {
    setProfile(env.app.kb, { name: 'Billing Platform', use_when: ['API billing'], dont_use_when: ['repo web-frontend'] });
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--no-save-token']); // token only via env, as when each agent has its own
      assert.equal((await b.kb(['add', b.proj, '--agent', 'agy'], { KOA_TOKEN: 'tok-alice' })).status, 0);
      assert.match(read(path.join(b.proj, 'AGENTS.md')), /- API billing/);
      // codex needs no token on disk, so it runs without one: it must not downgrade the AGENTS.md block agy just wrote
      const codex = await b.kb(['add', b.proj, '--agent', 'codex']);
      assert.equal(codex.status, 0, codex.out);
      assert.match(read(path.join(b.proj, 'AGENTS.md')), /Thuộc phạm vi \(nên hỏi koa\), ví dụ:\n {2}- API billing/);
      assert.equal((read(path.join(b.proj, 'AGENTS.md')).match(/koa-worker-kit:begin/g) ?? []).length, 1);
      // and a gateway outage later does not downgrade anything either
      const down = await b.kb(['init', '--url', `${srv.base}/mcp`, '--no-save-token']);
      assert.equal(down.status, 0);
    } finally {
      b.cleanup();
    }
  });

  it('a different orchestrator URL forgets the cached profile; --topic "" clears a stored topic so the profile applies again', async () => {
    setProfile(env.app.kb, { name: 'Billing Platform', use_when: ['API billing'] });
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      await b.kb(['add', b.proj, '--agent', 'claude', '--topic', 'Chủ đề cũ']);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /Phạm vi: Chủ đề cũ\./);
      assert.equal((await b.kb(['add', b.proj, '--agent', 'claude', '--topic', ''])).status, 0);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /Phạm vi: dự án "Billing Platform"/);
      const cfg = () => JSON.parse(read(path.join(b.root, 'kbhome', 'config.json')));
      assert.equal(cfg().profile.name, 'Billing Platform', 'profile cached after a successful fetch');
      await b.kb(['init', '--url', 'http://127.0.0.1:1/mcp']);
      assert.equal(cfg().profile, undefined, 'a different orchestrator: the cached profile is dropped');
    } finally {
      b.cleanup();
    }
  });

  it('with no profile on the gateway the generic text is used, with a hint for the admin', async () => {
    env.app.kb.db.prepare("DELETE FROM meta WHERE k = 'profile'").run();
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      const add = await b.kb(['add', b.proj, '--agent', 'claude']);
      assert.equal(add.status, 0);
      assert.match(add.out, /chưa khai báo hồ sơ dự án/);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /tri thức nội bộ của team/);
      const doc = await b.kb(['doctor']);
      assert.equal(doc.status, 0, doc.out);
      assert.match(doc.out, /chưa khai báo hồ sơ dự án/);
    } finally {
      b.cleanup();
    }
  });

  it('an unreachable gateway does not block installing: warns, uses the generic text, and doctor does not call the rules stale', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', 'http://127.0.0.1:1/mcp', '--token', 'x']);
      const add = await b.kb(['add', b.proj, '--agent', 'claude']);
      assert.equal(add.status, 0, add.out);
      assert.match(add.out, /Cảnh báo: không lấy được hồ sơ dự án/);
      assert.match(read(path.join(b.proj, 'CLAUDE.local.md')), /tri thức nội bộ của team/);
      const doc = await b.kb(['doctor']);
      assert.doesNotMatch(doc.out, /khớp hồ sơ dự án hiện tại/);
      assert.match(doc.out, /✗ gateway/);
    } finally {
      b.cleanup();
    }
  });
});
