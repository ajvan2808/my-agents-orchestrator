import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MockRunner, listen, synthReply, testApp, type TestEnv } from './helpers';

const BETA_CARD = `---
id: kb_beta1
questions:
  - "Chính sách nghỉ phép của team Beta"
tags: [beta]
project: beta
origin: internal
verified_at: 2026-12-02
ttl_days: 30
confidence: 0.8
---
## L0
Team Beta cho nghỉ phép 12 ngày mỗi năm.
`;

describe('MCP connection bound to a project (/mcp?project=…)', () => {
  let env: TestEnv;
  let srv: Awaited<ReturnType<typeof listen>>;
  const Q_ALPHA = 'Cấu hình dự án bí mật của team Alpha';
  const Q_BETA = 'Chính sách nghỉ phép của team Beta';
  const Q_SHARED = 'Orchestrator chạy bằng gì?';

  before(async () => {
    env = await testApp({ tokens: 'alice:tok-alice:alpha+beta,bob:tok-bob', runner: new MockRunner(() => synthReply({ sufficient: false, l0: '' })) });
    env.app.kb.settings.setMany({ s3_enabled: false, s4_enabled: false });
    fs.mkdirSync(path.join(env.root, 'cards/zz'), { recursive: true });
    fs.writeFileSync(path.join(env.root, 'cards/zz/kb_beta1.md'), BETA_CARD);
    await env.app.kb.reindexAll();
    srv = await listen(env.app);
  });
  after(async () => {
    await srv.close();
    env.cleanup();
  });

  const connect = async (query: string, token = 'tok-alice') => {
    const c = new Client({ name: 't', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  };
  const ask = async (c: Client, question: string) => ((await c.callTool({ name: 'ask', arguments: { question } })) as { content: { text: string }[] }).content[0].text;

  it('an unbound connection sees every project the token has, plus shared', async () => {
    const c = await connect('');
    assert.match(await ask(c, Q_ALPHA), /kb_0004/);
    assert.match(await ask(c, Q_BETA), /kb_beta1/);
    assert.match(await ask(c, Q_SHARED), /kb_0001/);
    await c.close();
  });

  it('?project=alpha sees alpha + shared only: beta knowledge does not leak into an alpha session', async () => {
    const c = await connect('?project=alpha');
    assert.match(await ask(c, Q_ALPHA), /kb_0004/);
    assert.match(await ask(c, Q_SHARED), /kb_0001/);
    assert.doesNotMatch(await ask(c, Q_BETA), /kb_beta1|12 ngày/);
    await c.close();
  });

  it('?project=beta is the mirror image', async () => {
    const c = await connect('?project=beta');
    assert.match(await ask(c, Q_BETA), /kb_beta1/);
    assert.doesNotMatch(await ask(c, Q_ALPHA), /kb_0004/);
    await c.close();
  });

  it('?project=shared sees shared only', async () => {
    const c = await connect('?project=shared');
    assert.match(await ask(c, Q_SHARED), /kb_0001/);
    assert.doesNotMatch(await ask(c, Q_ALPHA), /kb_0004/);
    assert.doesNotMatch(await ask(c, Q_BETA), /kb_beta1/);
    await c.close();
  });

  it('refuses a project the token has no access to (403), including for a worker with no projects', async () => {
    const post = (q: string, token: string) => fetch(`${srv.base}/mcp${q}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    assert.equal((await post('?project=gamma', 'tok-alice')).status, 403);
    assert.equal((await post('?project=alpha', 'tok-bob')).status, 403);
    assert.notEqual((await post('?project=shared', 'tok-bob')).status, 403);
  });

  it('writes belong to the bound project whatever the tool arguments claim', async () => {
    const c = await connect('?project=alpha');
    await c.callTool({ name: 'publish_result', arguments: { question: 'Câu hỏi thử nghiệm', result: 'Kết quả thử nghiệm', project: 'beta' } });
    await c.close();
    const files = fs.readdirSync(env.app.kb.cfg.inboxDir).filter((f) => f.endsWith('.json'));
    const rec = JSON.parse(fs.readFileSync(path.join(env.app.kb.cfg.inboxDir, files.at(-1)!), 'utf8'));
    assert.equal(rec.project, 'alpha');
  });

  it('tool descriptions tell the agent the scope, so it can skip the koa for unrelated prompts', async () => {
    const scoped = await connect('?project=alpha');
    const askTool = (await scoped.listTools()).tools.find((t) => t.name === 'ask')!;
    assert.match(askTool.description!, /DỰ ÁN "alpha"/);
    assert.match(askTool.description!, /KHÔNG dùng cho câu hỏi chung/);
    await scoped.close();
    const plain = await connect('');
    assert.match((await plain.listTools()).tools.find((t) => t.name === 'ask')!.description!, /KHÔNG dùng cho câu hỏi lập trình chung/);
    await plain.close();
  });
});
