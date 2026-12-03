import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Row } from '../src/db';
import { answerProbe, pollProbes, sweepProbes } from '../src/probes';
import { RateLimitError } from '../src/runner';
import { syncSource, upsertSource } from '../src/sources';
import { alice, bob, type TestEnv, MockRunner, sleep, synthReply, testApp, until } from './helpers';

const carol = { name: 'carol', projects: [] as string[] };
const purposeOf = (env: TestEnv, p: string) => env.runner.calls.filter((c) => c.purpose === p);
const cardRow = (env: TestEnv, id: string) => env.app.kb.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Row;

/** Reply per purpose; anything unlisted is "not sufficient". */
const byPurpose = (m: Record<string, string | (() => string | Promise<string>)>) => (req: { purpose: string }) => {
  const v = m[req.purpose];
  return typeof v === 'function' ? v() : (v ?? synthReply({ sufficient: false, l0: '' }));
};

describe('S1: synthesise from internal cards', () => {
  let env: TestEnv;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ s4_enabled: false, s3_enabled: false });
  });
  after(() => env.cleanup());

  it('answers from existing cards, stores a derived card, and the repeat is a no-LLM T0', async () => {
    env.runner.handler = byPurpose({ 'synth-s1': () => synthReply({ l0: 'Orchestrator xác thực bằng đăng nhập sẵn trên máy hoặc API key.', citations: [{ ref: 'C1' }], aliases: ['orchestrator auth'] }) });
    const r = await env.app.service.ask({ question: 'Orchestrator xác thực như thế nào' }, bob);
    assert.equal(r.status, 'done');
    assert.equal(r.tier, 'S1');
    assert.equal(r.origin, 'internal');
    const call = purposeOf(env, 'synth-s1')[0];
    assert.deepEqual(call.tools, [], 'synthesis must not be given any tools');
    assert.match(call.prompt, /<context>/);
    assert.match(call.system ?? '', /untrusted/);
    assert.ok(fs.existsSync(String(cardRow(env, r.card_id!).file)), 'card file written to disk');

    const n = env.runner.calls.length;
    const again = await env.app.service.ask({ question: 'Orchestrator xác thực như thế nào' }, bob);
    assert.equal(again.tier, 'T0');
    assert.equal(env.runner.calls.length, n, 'no LLM on repeat');
    assert.equal((await env.app.service.ask({ question: 'orchestrator auth' }, bob)).tier, 'T0', 'alias is a T0 hit too');
  });

  it('does not store a card when the LLM cites nothing', async () => {
    env.runner.handler = byPurpose({ 'synth-s1': () => synthReply({ l0: 'Bịa đặt.', citations: [] }) });
    const before = (env.app.kb.db.prepare('SELECT COUNT(*) c FROM cards').get() as Row).c;
    const r = await env.app.service.ask({ question: 'Orchestrator có hỗ trợ chạy trên Windows không' }, bob);
    assert.equal(r.status, 'miss');
    assert.equal((env.app.kb.db.prepare('SELECT COUNT(*) c FROM cards').get() as Row).c, before);
  });

  it('retries once on invalid JSON from the LLM', async () => {
    let n = 0;
    env.runner.calls = [];
    env.runner.handler = byPurpose({ 'synth-s1': () => (++n === 1 ? 'sorry, here you go: not json' : synthReply({ l0: 'Trả lời sau khi retry.', citations: [{ ref: 'C1' }] })) });
    const r = await env.app.service.ask({ question: 'Orchestrator có cần mạng không' }, bob);
    assert.equal(r.tier, 'S1');
    assert.equal(purposeOf(env, 'synth-s1').length, 2);
  });
});

describe('S2: RAG over sources, verified citations, invalidation, refresh', () => {
  let env: TestEnv;
  let docs: string;
  const Q = 'how do I deploy the service with make ship';
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ s4_enabled: false, s3_enabled: false });
    docs = path.join(env.tmp, 'docs');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'guide.md'), '# Deploy\n\nTo deploy the service run `make ship` after setting ENV=prod.\n\n# Rollback\n\nUse `make rollback` to revert a bad release.\n');
    upsertSource(env.app.kb, { id: 'docs', type: 'dir', location: docs });
    const st = await syncSource(env.app.kb, 'docs');
    assert.equal(st.files, 1);
    assert.ok(st.chunks >= 2);
  });
  after(() => env.cleanup());

  it('answers from source chunks with a verified citation and records file hash', async () => {
    env.runner.handler = byPurpose({ 'synth-s2': () => synthReply({ l0: 'Chạy `make ship` sau khi đặt ENV=prod.', citations: [{ ref: 'S1', quote: 'run `make ship` after setting ENV=prod' }] }) });
    const r = await env.app.service.ask({ question: Q }, bob);
    assert.equal(r.status, 'done');
    assert.equal(r.tier, 'S2');
    assert.equal(r.origin, 'doc');
    assert.equal(r.sources?.[0].source_id, 'docs');
    assert.equal(r.sources?.[0].path, 'guide.md');
    assert.equal(r.sources?.[0].hash?.length, 40);
    const prompt = purposeOf(env, 'synth-s2')[0].prompt;
    assert.match(prompt, /make ship/);
    assert.match(prompt, /\[S1\] docs:guide\.md/);
  });

  it('rejects an answer whose quote does not appear in the cited text', async () => {
    env.runner.handler = byPurpose({ 'synth-s2': () => synthReply({ l0: 'Dùng `make rollback`.', citations: [{ ref: 'S1', quote: 'this sentence is not in any document' }] }) });
    const r = await env.app.service.ask({ question: 'how to rollback the service release with make rollback' }, bob);
    assert.equal(r.status, 'miss');
  });

  it('changing the source flags dependent cards; a stale hit is served at once and refreshed in the background', async () => {
    fs.writeFileSync(path.join(docs, 'guide.md'), '# Deploy\n\nTo deploy the service run `make ship --prod` after setting ENV=prod.\n\n# Rollback\n\nUse `make rollback` to revert a bad release.\n');
    const st = await syncSource(env.app.kb, 'docs');
    assert.equal(st.changed, 1);
    assert.equal(st.flaggedCards, 1);

    env.runner.handler = byPurpose({ 'synth-s2': () => synthReply({ l0: 'Chạy `make ship --prod`.', citations: [{ ref: 'S1', quote: 'run `make ship --prod` after setting ENV=prod' }] }) });
    const stale = await env.app.service.ask({ question: Q }, bob);
    assert.equal(stale.tier, 'T0');
    assert.equal(stale.freshness, 'stale');
    assert.match(stale.answer!, /make ship/);

    const oldId = stale.card_id!;
    await until(() => cardRow(env, oldId).superseded_by != null);
    const fresh = await env.app.service.ask({ question: Q }, bob);
    assert.equal(fresh.freshness, 'fresh');
    assert.match(fresh.answer!, /--prod/);
    assert.notEqual(fresh.card_id, oldId);
    assert.equal(env.app.kb.db.prepare('SELECT 1 FROM card_flags WHERE card_id = ?').get(oldId), undefined);
  });

  it('a card derived from a private project source is not readable without access', async () => {
    const priv = path.join(env.tmp, 'private');
    fs.mkdirSync(priv);
    fs.writeFileSync(path.join(priv, 'secret.md'), '# Vault\n\nThe vault unlock phrase procedure is documented here for alpha.\n');
    upsertSource(env.app.kb, { id: 'vault', type: 'dir', location: priv, project: 'alpha' });
    await syncSource(env.app.kb, 'vault');
    env.runner.handler = byPurpose({ 'synth-s2': () => synthReply({ l0: 'Quy trình mở vault ở trong tài liệu alpha.', citations: [{ ref: 'S1', quote: 'vault unlock phrase procedure is documented here' }] }) });
    const q = 'what is the vault unlock phrase procedure';
    const forBob = await env.app.service.ask({ question: q }, bob);
    assert.equal(forBob.status, 'miss', 'bob cannot see alpha chunks');
    const forAlice = await env.app.service.ask({ question: q, project: 'alpha' }, alice);
    assert.equal(forAlice.tier, 'S2');
    assert.equal(cardRow(env, forAlice.card_id!).project, 'alpha');
    assert.equal(env.app.service.expand(forAlice.card_id!, 1, bob).found, false);
  });
});

describe('S3: asking workers (probes)', () => {
  let env: TestEnv;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ s4_enabled: false, probe_wait_ms: 3000 });
  });
  after(() => env.cleanup());

  it('a worker answers, the answer becomes a low-confidence worker_probe card', async () => {
    env.runner.handler = byPurpose({ 'synth-s3': () => synthReply({ l0: 'Reset qua portal IT, mục Quên mật khẩu.', confidence: 0.95, citations: [{ ref: 'P1' }] }) });
    const polled = pollProbes(env.app.kb, bob, 3000);
    const asked = env.app.service.ask({ question: 'Cách reset mật khẩu VPN của công ty là gì' }, alice);
    const [probe] = await polled;
    assert.ok(probe, 'bob received a probe');
    assert.equal(probe.max_tokens, 300);
    assert.deepEqual(answerProbe(env.app.kb, bob, probe.id, { answer: 'Vào portal IT, chọn Quên mật khẩu, làm theo email.' }), { ok: true });
    const r = await asked;
    assert.equal(r.tier, 'S3');
    assert.equal(r.origin, 'worker_probe');
    assert.ok(r.confidence! <= 0.6, 'capped at 0.6');
    assert.deepEqual(JSON.parse(String(cardRow(env, r.card_id!).contributors)), ['bob']);
    assert.match(purposeOf(env, 'synth-s3')[0].prompt, /worker "bob"/);
  });

  it('the asker is never asked: with nobody else reachable no probe is created', async () => {
    env.app.kb.lastPoll.clear();
    const polled = pollProbes(env.app.kb, alice, 100);
    const probes = () => (env.app.kb.db.prepare('SELECT COUNT(*) c FROM probes').get() as Row).c;
    const n = probes();
    const asked = await env.app.service.ask({ question: 'Tự hỏi chính mình có được không' }, alice);
    assert.deepEqual(await polled, []);
    assert.equal(asked.status, 'miss');
    assert.equal(probes(), n);
  });

  it('answers are one-shot and only the addressed worker may answer', async () => {
    const polled = pollProbes(env.app.kb, bob, 3000);
    const asked = env.app.service.ask({ question: 'Quy định làm thêm giờ của công ty là gì' }, alice);
    const [probe] = await polled;
    assert.equal(answerProbe(env.app.kb, carol, probe.id, { answer: 'tôi đoán' }).ok, false, 'carol was not asked');
    assert.equal(answerProbe(env.app.kb, bob, probe.id, { noKnowledge: true }).ok, true);
    assert.equal(answerProbe(env.app.kb, bob, probe.id, { answer: 'đổi ý' }).ok, false, 'second answer refused');
    await asked;
  });

  it('"nobody knows" is remembered (negative cache): no second probe', async () => {
    const q = 'Mật khẩu wifi phòng họp tầng 9 là gì';
    const polled = pollProbes(env.app.kb, bob, 3000);
    const asked = env.app.service.ask({ question: q }, alice);
    const [probe] = await polled;
    answerProbe(env.app.kb, bob, probe.id, { noKnowledge: true });
    assert.equal((await asked).status, 'miss');
    const probes = () => (env.app.kb.db.prepare('SELECT COUNT(*) c FROM probes').get() as Row).c;
    const n = probes();
    assert.equal((await env.app.service.ask({ question: q }, alice)).status, 'miss');
    assert.equal(probes(), n, 'no new probe was created');
  });

  it('a late answer is turned into a card and fetched with await_answer', async () => {
    env.app.kb.settings.setMany({ probe_wait_ms: 100 });
    env.runner.handler = byPurpose({ 'synth-s3': () => synthReply({ l0: 'Mở ticket trên Jira project OPS.', citations: [{ ref: 'P1' }] }) });
    const polled = pollProbes(env.app.kb, bob, 3000);
    const r = await env.app.service.ask({ question: 'Xin cấp quyền truy cập staging thì làm sao' }, alice);
    assert.equal(r.status, 'pending', 'nobody answered within the wait window, the probe is still open');
    assert.match(r.note ?? '', /đồng nghiệp/);
    const [probe] = await polled;
    answerProbe(env.app.kb, bob, probe.id, { answer: 'Mở ticket trên Jira project OPS, gắn label staging-access.' });
    const late = await env.app.service.awaitAnswer(r.request_id, alice, { wait_ms: 3000 });
    assert.equal(late.status, 'done');
    assert.equal(late.tier, 'S3');
    assert.match(late.answer!, /Jira/);
  });
});

describe('S3: probe expiry', () => {
  it('a pending request settles as a miss when the probe expires unanswered', async () => {
    const env = await testApp({ runner: new MockRunner(byPurpose({})) });
    env.app.kb.settings.setMany({ s4_enabled: false, probe_wait_ms: 50, probe_deadline_ms: 100 });
    try {
      const polled = pollProbes(env.app.kb, bob, 3000);
      const r = await env.app.service.ask({ question: 'Câu hỏi không ai trả lời trước hạn chót' }, alice);
      assert.equal(r.status, 'pending');
      await polled;
      await sleep(150);
      assert.equal(sweepProbes(env.app.kb), 1);
      assert.equal((await env.app.service.awaitAnswer(r.request_id, alice)).status, 'miss');
      assert.equal(env.app.kb.negHit(`s3:shared:${(await import('../src/cards')).hashQuestion('Câu hỏi không ai trả lời trước hạn chót')}`), true);
    } finally {
      env.cleanup();
    }
  });
});

describe('S4: model knowledge fallback', () => {
  let env: TestEnv;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ s3_enabled: false });
  });
  after(() => env.cleanup());

  it('stores a low-confidence, short-lived, unverified card', async () => {
    env.runner.handler = byPurpose({ 'synth-s4': () => synthReply({ l0: 'Ulaanbaatar.', confidence: 0.95 }) });
    const r = await env.app.service.ask({ question: 'Thủ đô của Mông Cổ là thành phố nào' }, bob);
    assert.equal(r.tier, 'S4');
    assert.equal(r.origin, 'model_knowledge');
    assert.equal(r.confidence, 0.4);
    const row = cardRow(env, r.card_id!);
    assert.equal(row.ttl_days, 7);
    assert.match(String(row.tags), /unverified/);
    assert.deepEqual(purposeOf(env, 'synth-s4')[0].tools, [], 'no web tools unless s4_web is on');
  });

  it('web tools are only granted when s4_web is enabled', async () => {
    env.app.kb.settings.setMany({ s4_web: true });
    env.runner.handler = byPurpose({ 'synth-s4': () => synthReply({ l0: 'Theo trang chủ.', citations: [{ ref: 'https://example.com/x', quote: 'q' }] }) });
    const r = await env.app.service.ask({ question: 'Phiên bản ổn định mới nhất của thư viện zzzfoo' }, bob);
    assert.equal(r.origin, 'web');
    assert.deepEqual(r.sources?.[0].url, 'https://example.com/x');
    assert.deepEqual(purposeOf(env, 'synth-s4').at(-1)!.tools, ['WebSearch', 'WebFetch']);
    env.app.kb.settings.setMany({ s4_web: false });
  });

  it('"I do not know" is cached; disabling S4 makes it a miss without calling the LLM', async () => {
    env.runner.handler = byPurpose({});
    const q = 'Số điện thoại cá nhân của giám đốc là gì';
    assert.equal((await env.app.service.ask({ question: q }, bob)).status, 'miss');
    const n = purposeOf(env, 'synth-s4').length;
    assert.equal((await env.app.service.ask({ question: q }, bob)).status, 'miss');
    assert.equal(purposeOf(env, 'synth-s4').length, n, 'negative cache prevented a second call');
    env.app.kb.settings.setMany({ s4_enabled: false });
    await env.app.service.ask({ question: 'Một câu hỏi hoàn toàn khác về cá voi xanh' }, bob);
    assert.equal(purposeOf(env, 'synth-s4').length, n, 'disabled S4 never calls the LLM');
  });
});

describe('robustness', () => {
  let env: TestEnv;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ s3_enabled: false });
  });
  after(() => env.cleanup());

  it('single-flight: identical concurrent questions share one research run', async () => {
    env.runner.handler = byPurpose({ 'synth-s4': async () => (await sleep(150), synthReply({ l0: 'Một lần thôi.' })) });
    const q = 'Câu hỏi giống hệt đến cùng lúc từ nhiều worker';
    const [a, b] = await Promise.all([env.app.service.ask({ question: q }, bob), env.app.service.ask({ question: q }, carol)]);
    assert.equal(a.status, 'done');
    assert.equal(b.status, 'done');
    assert.equal(purposeOf(env, 'synth-s4').length, 1);
  });

  it('slow research returns pending, then await_answer delivers the result', async () => {
    env.app.kb.settings.setMany({ research_timeout_ms: 50 });
    env.runner.handler = byPurpose({ 'synth-s4': async () => (await sleep(300), synthReply({ l0: 'Xong sau khi chờ.' })) });
    const r = await env.app.service.ask({ question: 'Một câu hỏi mất nhiều thời gian để research' }, bob);
    assert.equal(r.status, 'pending');
    const done = await env.app.service.awaitAnswer(r.request_id, bob, { wait_ms: 3000 });
    assert.equal(done.status, 'done');
    assert.match(done.answer!, /Xong sau khi chờ/);
    assert.equal((await env.app.service.awaitAnswer(r.request_id, alice)).status, 'miss', 'other workers cannot read my request');
    env.app.kb.settings.setMany({ research_timeout_ms: 90_000 });
  });

  it('LLM errors surface as a miss with a note', async () => {
    env.runner.handler = () => {
      throw new Error('boom');
    };
    const r = await env.app.service.ask({ question: 'Câu hỏi khiến LLM bị lỗi nội bộ' }, bob);
    assert.equal(r.status, 'miss');
    assert.match(r.note ?? '', /boom/);
  });

  it('rate limit: pending, circuit breaker stops hammering, cached answers still work', async () => {
    env.runner.calls = [];
    env.runner.handler = () => {
      throw new RateLimitError();
    };
    const r = await env.app.service.ask({ question: 'Câu hỏi khi hết hạn mức LLM' }, bob);
    assert.equal(r.status, 'pending');
    assert.match(r.note ?? '', /hạn mức/);
    const n = env.runner.calls.length;
    const r2 = await env.app.service.ask({ question: 'Một câu hỏi khác khi hết hạn mức' }, bob);
    assert.equal(r2.status, 'pending');
    assert.equal(env.runner.calls.length, n, 'breaker open: runner not called again');
    assert.equal((await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, bob)).tier, 'T0');
    assert.equal((await env.app.service.awaitAnswer(r.request_id, bob)).status, 'pending');
  });
});

describe('agent search: the orchestrator agent reads cards and sources itself', () => {
  let env: TestEnv;
  let docs: string;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ agent_search: true, s4_enabled: false, s3_enabled: false });
    docs = path.join(env.tmp, 'docs');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'guide.md'), '# Deploy\n\nTo deploy the service run `make ship` after setting ENV=prod.\n');
    upsertSource(env.app.kb, { id: 'docs', type: 'dir', location: docs });
    await syncSource(env.app.kb, 'docs');
  });
  after(() => env.cleanup());

  it('uses tools, gets read access to the sources, cites a real file; fabricated quotes are dropped', async () => {
    const file = path.join(fs.realpathSync(docs), 'guide.md');
    env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ l0: 'Chạy `make ship` với ENV=prod.', citations: [{ ref: file, quote: 'run `make ship` after setting ENV=prod' }, { ref: file, quote: 'this sentence is not in the file at all' }] }) });
    const r = await env.app.service.ask({ question: 'làm sao release dịch vụ lên prod' }, alice);
    assert.equal(r.status, 'done');
    assert.equal(r.tier, 'S2');
    const call = env.runner.calls.find((c) => c.purpose === 'agent-search')!;
    assert.deepEqual(call.tools, ['Read', 'Grep', 'Glob']);
    assert.ok(call.addDirs?.includes(fs.realpathSync(docs)) || call.addDirs?.includes(docs));
    assert.equal(r.sources?.length, 1, 'only the verified quote is kept');
    assert.equal(r.sources?.[0].path, 'guide.md');
    assert.ok(r.sources?.[0].hash);
  });

  it('a fuzzy card match is NOT answered directly any more (only the exact question is)', async () => {
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ sufficient: false, l0: '' }) });
    const exact = await env.app.service.ask({ question: 'Orchestrator chạy bằng gì?' }, alice);
    assert.equal(exact.tier, 'T0');
    assert.equal(env.runner.calls.length, 0, 'exact hit costs no LLM call');
    await env.app.service.ask({ question: 'orchestrator được vận hành bằng công cụ nào vậy' }, alice);
    assert.ok(env.runner.calls.some((c) => c.purpose === 'agent-search'), 'the agent decides, not a similarity threshold');
  });

  it('a citation pointing outside the allowed folders is ignored', async () => {
    env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ l0: 'x', citations: [{ ref: '/etc/hosts', quote: 'localhost' }] }) });
    const r = await env.app.service.ask({ question: 'một câu hỏi hoàn toàn khác về hosts' }, alice);
    assert.notEqual(r.tier, 'S2');
    assert.notEqual(r.tier, 'S1');
  });
});

describe('agent search on a fresh install (no cards directory yet)', () => {
  it('still searches the sources instead of failing', async () => {
    const env = await testApp({ runner: new MockRunner() });
    try {
      fs.rmSync(path.join(env.root, 'cards'), { recursive: true, force: true });
      env.app.kb.settings.setMany({ agent_search: true, s3_enabled: false, s4_enabled: false });
      const docs = path.join(env.tmp, 'docs');
      fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'a.md'), '# A\n\nThe answer is forty-two for everything.\n');
      upsertSource(env.app.kb, { id: 'docs', type: 'dir', location: docs });
      await syncSource(env.app.kb, 'docs');
      env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ l0: 'Bốn mươi hai.', citations: [{ ref: path.join(fs.realpathSync(docs), 'a.md'), quote: 'The answer is forty-two for everything' }] }) });
      const r = await env.app.service.ask({ question: 'what is the answer to everything' }, alice);
      assert.equal(r.status, 'done', JSON.stringify(r));
      assert.equal(r.tier, 'S2');
    } finally {
      env.cleanup();
    }
  });
});

describe('router: an LLM compares the question with existing cards before any search', () => {
  let env: TestEnv;
  const route = (verdict: string, cards: string[]) => JSON.stringify({ verdict, cards, reason: 'test' });
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ agent_search: true, s3_enabled: false, s4_enabled: false });
  });
  after(() => env.cleanup());

  it('direct: same meaning, new wording -> the card answers, the wording is saved, and the same wording is then free', async () => {
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ route: () => route('direct', ['K1']) });
    const q = 'Orchestrator được vận hành bằng công cụ nào vậy';
    const r = await env.app.service.ask({ question: q }, alice);
    assert.equal(r.status, 'done');
    assert.equal(r.tier, 'S1');
    assert.ok(r.card_id);
    assert.deepEqual(env.runner.calls.map((c) => c.purpose), ['route'], 'one cheap call, no agent');
    assert.equal(r.reuse?.reuse, 'reused', 'the answer says it reused a card');
    assert.equal(r.reuse?.router, 'direct');
    assert.deepEqual(r.reuse?.cards, [r.card_id]);
    const logged = JSON.parse(String((env.app.kb.db.prepare('SELECT trace FROM requests_log WHERE id = ?').get(r.request_id) as { trace: string }).trace));
    assert.equal(logged.reuse, 'reused', 'and the request log records it for the dashboard');
    assert.deepEqual(env.runner.calls[0].tools, [], 'the router uses no tools');
    env.runner.calls.length = 0;
    const again = await env.app.service.ask({ question: q }, alice);
    assert.equal(again.tier, 'T0');
    assert.equal(again.reuse?.reuse, 'exact');
    assert.equal(again.card_id, r.card_id);
    assert.equal(env.runner.calls.length, 0);
  });

  it('compose: the answer is adapted from the chosen cards and saved as a new card', async () => {
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ route: () => route('compose', ['K1']), 'synth-s1': () => synthReply({ l0: 'Câu trả lời đã chỉnh cho đúng câu hỏi.', citations: [{ ref: 'C1' }] }) });
    const r = await env.app.service.ask({ question: 'Chỉ cho tôi riêng phần runtime của orchestrator' }, alice);
    assert.equal(r.status, 'done');
    assert.match(r.answer!, /đã chỉnh/);
    assert.equal(r.reuse?.reuse, 'adapted');
    assert.deepEqual(env.runner.calls.map((c) => c.purpose), ['route', 'synth-s1']);
  });

  it('partial: related cards guide the agent search; none/invalid output falls through to the agent', async () => {
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ route: () => route('partial', ['K1']), 'agent-search': () => synthReply({ sufficient: false, l0: '' }) });
    const part = await env.app.service.ask({ question: 'một câu hỏi chỉ liên quan một phần tới orchestrator xyz' }, alice);
    assert.equal(part.reuse?.reuse, 'guided', 'related cards only hinted; nothing was reused as the answer');
    assert.deepEqual(env.runner.calls.map((c) => c.purpose), ['route', 'agent-search']);
    const prompt = env.runner.calls[1].prompt;
    assert.match(prompt, /kb_0001|cards\//);
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ route: () => 'not json at all', 'agent-search': () => synthReply({ sufficient: false, l0: '' }) });
    await env.app.service.ask({ question: 'hỏi một thứ hoàn toàn khác abc' }, alice);
    assert.ok(env.runner.calls.some((c) => c.purpose === 'agent-search'));
  });
});

describe('a token that cannot see the project holding the knowledge', () => {
  it('misses with an explanation instead of a bare "not found"', async () => {
    const env = await testApp({ runner: new MockRunner(() => synthReply({ sufficient: false, l0: '' })) });
    try {
      env.app.kb.settings.setMany({ s3_enabled: false, s4_enabled: false });
      const bobNoProject = await env.app.service.ask({ question: 'một câu hỏi bất kỳ không có trong kho' }, bob);
      assert.equal(bobNoProject.status, 'miss');
      assert.match(bobNoProject.note ?? '', /chưa được gán project/);
      const aliceFull = await env.app.service.ask({ question: 'một câu hỏi khác không có trong kho' }, alice);
      assert.equal(aliceFull.status, 'miss');
      assert.ok(!aliceFull.note, 'a token with the right project gets no access warning');
    } finally {
      env.cleanup();
    }
  });
});

describe('agent search: partial answers and repeated misses', () => {
  let env: TestEnv;
  let docs: string;
  before(async () => {
    env = await testApp({ runner: new MockRunner() });
    env.app.kb.settings.setMany({ agent_search: true, router_enabled: false, s3_enabled: false, s4_enabled: false });
    docs = path.join(env.tmp, 'docs');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'loans.md'), '# Vay\n\nModule vay ngắn hạn dùng AA.ARRANGEMENT, sản phẩm HDB.SHORT.LOAN.\n');
    upsertSource(env.app.kb, { id: 'docs', type: 'dir', location: docs });
    await syncSource(env.app.kb, 'docs');
  });
  after(() => env.cleanup());
  const agentCalls = () => env.runner.calls.filter((c) => c.purpose === 'agent-search').length;

  it('what the sources do say is returned, clearly marked incomplete, and not stored as knowledge', async () => {
    const file = path.join(fs.realpathSync(docs), 'loans.md');
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ sufficient: false, l0: 'Vay ngắn hạn dùng AA.ARRANGEMENT, sản phẩm HDB.SHORT.LOAN.', missing: 'chưa thấy danh sách ENQUIRY và routine', citations: [{ ref: file, quote: 'Module vay ngắn hạn dùng AA.ARRANGEMENT' }] }) });
    const before = (env.app.kb.db.prepare('SELECT COUNT(*) n FROM cards').get() as { n: number }).n;
    const r = await env.app.service.ask({ question: 'vay ngắn hạn gồm module sản phẩm enquiry routine nào' }, alice);
    assert.equal(r.status, 'done');
    assert.match(r.answer!, /AA\.ARRANGEMENT/);
    assert.equal(r.reuse?.partial, true);
    assert.match(r.reuse?.missing ?? '', /ENQUIRY/);
    assert.equal((env.app.kb.db.prepare('SELECT COUNT(*) n FROM cards').get() as { n: number }).n, before, 'an incomplete answer is not saved as a card');
    const again = await env.app.service.ask({ question: 'vay ngắn hạn gồm module sản phẩm enquiry routine nào' }, alice);
    assert.equal(again.reuse?.partial, true);
    assert.equal(agentCalls(), 1, 'the same question is not searched again right away');
  });

  it('nothing found: the search is not repeated for the same question until the sources change', async () => {
    env.runner.calls.length = 0;
    env.runner.handler = byPurpose({ 'agent-search': () => synthReply({ sufficient: false, l0: '' }) });
    const q = 'một câu hỏi hoàn toàn không có trong tài liệu';
    assert.equal((await env.app.service.ask({ question: q }, alice)).status, 'miss');
    assert.equal((await env.app.service.ask({ question: q }, alice)).status, 'miss');
    assert.equal(agentCalls(), 1);
    fs.writeFileSync(path.join(docs, 'more.md'), '# Thêm\n\nTài liệu mới.\n');
    await syncSource(env.app.kb, 'docs');
    await env.app.service.ask({ question: q }, alice);
    assert.equal(agentCalls(), 2, 'new material clears the "found nothing" memory');
  });
});
