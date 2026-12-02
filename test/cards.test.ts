import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { hashQuestion, normalize, parseCard, serializeCard, tokens } from '../src/cards';
import { HashEmbedder, dot } from '../src/embed';
import { alice, bob, listen, type TestEnv, testApp } from './helpers';

let env: TestEnv;
before(async () => {
  env = await testApp();
});
after(() => env.cleanup());

describe('normalisation & card format', () => {
  it('ignores case, punctuation and Vietnamese diacritics', () => {
    assert.equal(hashQuestion('Orchestrator chạy bằng gì?'), hashQuestion('  orchestrator CHAY bang gi '));
    assert.deepEqual(tokens('Đáp án của API X'), ['dap', 'an', 'api']);
    assert.equal(normalize('Đường dẫn'), 'duong dan');
  });
  it('card serialisation round-trips', () => {
    const raw = fs.readFileSync(path.resolve('test/fixtures/cards/00/kb_0001.md'), 'utf8');
    const c = parseCard('x.md', raw);
    const again = parseCard('x.md', serializeCard(c));
    assert.deepEqual({ ...again, file: '' }, { ...c, file: '' });
  });
  it('rejects malformed cards', () => {
    assert.throws(() => parseCard('x', 'no frontmatter'), /frontmatter/);
    assert.throws(() => parseCard('x', '---\nid: a\nquestions: [q]\n---\n## L1\nx'), /L0/);
  });
});

describe('hash embedder', () => {
  it('similar text is closer than unrelated text', async () => {
    const e = new HashEmbedder();
    const [a, b, c] = await e.embed(['rate limit của API X là bao nhiêu', 'API X rate limits', 'cách nấu phở bò'], 'passage');
    assert.ok(dot(a, b) > dot(a, c) + 0.1, `${dot(a, b)} vs ${dot(a, c)}`);
  });
});

describe('ask: T0 / T1 (no LLM)', () => {
  it('T0 exact hit; depth 0 returns L0 only', async () => {
    const r = await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, bob);
    assert.equal(r.tier, 'T0');
    assert.equal(r.card_id, 'kb_0001');
    assert.match(r.answer!, /Claude Code CLI/);
    assert.doesNotMatch(r.answer!, /hàng đợi/);
  });
  it('T0 survives accent/punctuation differences; depth 1 adds the brief', async () => {
    assert.equal((await env.app.service.ask({ question: 'orchestrator chay bang gi' }, bob)).tier, 'T0');
    assert.match((await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?', depth: 1 }, bob)).answer!, /hàng đợi/);
  });
  it('T1 paraphrase via BM25 coverage', async () => {
    const r = await env.app.service.ask({ question: 'thứ tự nguồn research mà orchestrator dùng' }, bob);
    assert.equal(r.tier, 'T1');
    assert.equal(r.card_id, 'kb_0003');
  });
  it('T1 via vectors catches a typo that BM25 coverage rejects', async () => {
    env.app.kb.settings.setMany({ vec_threshold: 0.3 });
    const r = await env.app.service.ask({ question: 'orchestrater chay' }, bob).catch((e) => ({ status: 'err', note: String(e) }));
    // the mock runner throws if the LLM is reached, so a non-error answer here proves the vector path answered
    assert.equal(r.status, 'done', JSON.stringify(r));
    assert.equal((r as { tier: string }).tier, 'T1');
    env.app.kb.settings.setMany({ vec_threshold: 0 });
  });
  it('default vector threshold does not accept an unrelated question', async () => {
    const r = await env.app.service.ask({ question: 'cách nấu phở bò ngon nhất' }, bob);
    assert.notEqual(r.tier, 'T1');
    assert.equal(r.status, 'miss');
  });
  it('max_tokens clips the answer', async () => {
    const r = await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?', depth: 1, max_tokens: 50 }, bob);
    assert.ok(r.answer!.length <= 50 * 4 + 4);
  });
  it('every request is logged', () => {
    const n = (env.app.kb.db.prepare('SELECT COUNT(*) c FROM requests_log').get() as { c: number }).c;
    assert.ok(n >= 5);
  });
});

describe('ACL by project', () => {
  const q = 'Cấu hình dự án bí mật của team Alpha';
  it('worker with access sees the card', async () => assert.equal((await env.app.service.ask({ question: q }, alice)).tier, 'T0'));
  it('expand respects ACL', () => {
    assert.equal(env.app.service.expand('kb_0004', 1, bob).found, false);
    assert.equal(env.app.service.expand('kb_0004', 1, alice).found, true);
  });
});

describe('expand / publish / feedback', () => {
  it('expand returns deeper levels', () => assert.match(env.app.service.expand('kb_0001', 2, bob).text, /tiến trình mới/));
  it('publish_result writes an inbox record, coercing unauthorised projects to shared', () => {
    const { id, project } = env.app.service.publishResult({ question: 'q?', result: 'r', sources: ['http://x'], project: 'alpha' }, bob);
    assert.equal(project, 'shared');
    const rec = JSON.parse(fs.readFileSync(path.join(env.app.kb.cfg.inboxDir, `${id}.json`), 'utf8'));
    assert.equal(rec.worker, 'bob');
    assert.equal(env.app.service.publishResult({ question: 'q?', result: 'r', project: 'alpha' }, alice).project, 'alpha');
  });
  it('feedback is stored', () => {
    env.app.service.feedback({ card_id: 'kb_0001', useful: true }, bob);
    assert.equal((env.app.kb.db.prepare('SELECT COUNT(*) c FROM feedback').get() as { c: number }).c, 1);
  });
});

describe('MCP over HTTP (end to end)', () => {
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    srv = await listen(env.app);
  });
  after(() => srv.close());

  const connect = async (token: string) => {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  };
  const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);

  it('rejects missing/invalid token with 401', async () => {
    assert.equal((await fetch(`${srv.base}/mcp`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer nope' } })).status, 401);
  });
  it('lists the tools and answers ask', async () => {
    const c = await connect('tok-bob');
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['ask', 'await_answer', 'expand', 'feedback', 'publish_result']);
    const out = text(await c.callTool({ name: 'ask', arguments: { question: 'Worker cần setup gì để dùng hệ thống?' } }));
    assert.match(out, /\[T0/);
    assert.match(out, /kb_0002/);
    await c.close();
  });
  it('token identity drives ACL', async () => {
    const q = 'Cấu hình dự án bí mật của team Alpha';
    const a = await connect('tok-alice');
    const b = await connect('tok-bob');
    assert.match(text(await a.callTool({ name: 'ask', arguments: { question: q } })), /kb_0004/);
    // bob has no access and the mock LLM would throw => the gateway reports a miss/error note, never the private card
    assert.doesNotMatch(text(await b.callTool({ name: 'ask', arguments: { question: q } })), /kb_0004/);
    await a.close();
    await b.close();
  });
});
