import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { curateInbox, inboxFiles } from '../src/curate';
import type { Row } from '../src/db';
import { redactSecrets } from '../src/secrets';
import { RateLimitError } from '../src/runner';
import { MockRunner, bob, alice, testApp } from './helpers';

// Token-shaped fixtures are assembled at runtime so no source file contains a complete, scanner-detectable secret.
const AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const GH_TOKEN = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
const PEM_BEGIN = ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('');
const PEM_END = ['-----END RSA ', 'PRIVATE KEY-----'].join('');
const itemsIn = (prompt: string) => [...prompt.matchAll(/<item id="([^"]+)" worker="([^"]+)">\nQuestion: (.*)/g)].map((m) => ({ id: m[1], worker: m[2], question: m[3] }));
const card = (q: string, l0: string, extra: object = {}) => ({ questions: [q], tags: ['t'], l0, l1: '', l2: '', confidence: 0.9, volatility: 'slow', ...extra });
const files = (dir: string, sub: string) => (fs.existsSync(path.join(dir, sub)) ? fs.readdirSync(path.join(dir, sub)) : []);

describe('secret redaction', () => {
  it('redacts common credentials and flags private keys as fatal', () => {
    const r = redactSecrets(`key ${AWS_KEY} token ${GH_TOKEN} password=hunter2hunter2 Bearer abcdefghijklmnopqrstuvwxyz123456`);
    assert.ok(r.found.length >= 4);
    assert.doesNotMatch(r.text, /AKIA|ghp_|hunter2|abcdefghijklmnop/);
    assert.equal(r.fatal, false);
    assert.equal(redactSecrets(`${PEM_BEGIN}\nMIIE\n${PEM_END}`).fatal, true);
  });
  it('leaves ordinary text alone', () => {
    const r = redactSecrets('Chạy `make ship` rồi kiểm tra port 4100.');
    assert.deepEqual(r.found, []);
    assert.equal(r.text, 'Chạy `make ship` rồi kiểm tra port 4100.');
  });
});

describe('curate inbox', () => {
  it('create / merge / discard; secrets never reach the LLM or the card; originals are archived', async () => {
    const runner = new MockRunner((req) => {
      const decisions = itemsIn(req.prompt).map((it) => {
        if (/debug/.test(it.question)) return { id: it.id, action: 'create', reason: 'new', card: card('Cách bật chế độ debug cho gateway?', 'Đặt KB_DEBUG=1 rồi khởi động lại gateway.') };
        if (/AWS/.test(it.question)) return { id: it.id, action: 'create', reason: 'new', card: card('Cách cấu hình AWS cho worker?', 'Dùng profile mặc định; không ghi key vào repo.') };
        if (/chạy bằng gì/.test(it.question)) return { id: it.id, action: 'merge', merge_into: 'kb_0001', reason: 'extends', card: card('Orchestrator được vận hành ra sao?', 'Orchestrator chạy bằng Claude Code CLI headless và nay có thêm hàng đợi.') };
        return { id: it.id, action: 'discard', reason: 'trivial' };
      });
      return JSON.stringify({ decisions });
    });
    const env = await testApp({ runner });
    try {
      const svc = env.app.service;
      const kb = env.app.kb;
      svc.publishResult({ question: 'Cách bật chế độ debug cho gateway', result: 'Đặt KB_DEBUG=1.' }, bob);
      svc.publishResult({ question: 'Cấu hình AWS cho worker', result: `Dùng ${AWS_KEY} với secret_key=abcd1234abcd1234 trong ~/.aws.` }, bob);
      svc.publishResult({ question: 'Khoá riêng của server', result: `${PEM_BEGIN}\nMIIEabc\n${PEM_END}` }, bob);
      svc.publishResult({ question: 'Orchestrator chạy bằng gì', result: 'Claude Code CLI, có hàng đợi giới hạn đồng thời.' }, alice);
      svc.publishResult({ question: 'Hôm nay trời đẹp', result: 'ừ' }, bob);

      const s = await curateInbox(kb);
      assert.deepEqual({ created: s.created, merged: s.merged, discarded: s.discarded, failed: s.failed, remaining: s.remaining }, { created: 2, merged: 1, discarded: 2, failed: 0, remaining: 0 });
      assert.equal(s.redacted, 1);
      assert.equal(runner.calls.length, 1, 'one batched LLM call for the whole inbox');
      const prompt = runner.calls[0].prompt;
      assert.doesNotMatch(prompt, new RegExp(`${AWS_KEY}|abcd1234abcd1234|PRIVATE KEY|MIIEabc`));
      assert.match(prompt, /\[REDACTED\]/);

      assert.equal(files(kb.cfg.inboxDir, 'processed').length, 5);
      assert.equal(inboxFiles(kb).length, 0);

      // created cards: unverified-ish confidence, contributor recorded, searchable
      const created = await svc.ask({ question: 'Cách bật chế độ debug cho gateway?' }, bob);
      assert.equal(created.tier, 'T0');
      assert.equal(created.origin, 'worker_result');
      assert.ok(created.confidence! <= 0.6);
      const row = kb.db.prepare('SELECT * FROM cards WHERE id = ?').get(created.card_id!) as Row;
      assert.deepEqual(JSON.parse(String(row.contributors)), ['bob']);
      const awsCards = kb.db.prepare("SELECT l0, l1, l2 FROM cards WHERE questions LIKE '%AWS%'").all() as Row[];
      assert.equal(awsCards.length, 1);
      assert.doesNotMatch(JSON.stringify(awsCards), new RegExp(AWS_KEY));

      // merged: old card superseded, new one answers the old question and keeps its questions + contributors
      const merged = await svc.ask({ question: 'Orchestrator chạy bằng gì?' }, bob);
      assert.notEqual(merged.card_id, 'kb_0001');
      assert.match(merged.answer!, /hàng đợi/);
      const old = kb.db.prepare("SELECT superseded_by FROM cards WHERE id = 'kb_0001'").get() as Row;
      assert.equal(old.superseded_by, merged.card_id);
      assert.deepEqual(JSON.parse(String((kb.db.prepare('SELECT supersedes FROM cards WHERE id = ?').get(merged.card_id!) as Row).supersedes)), ['kb_0001']);
      assert.deepEqual(JSON.parse(String((kb.db.prepare('SELECT contributors FROM cards WHERE id = ?').get(merged.card_id!) as Row).contributors)), ['alice']);
      assert.match(fs.readFileSync(String((kb.db.prepare("SELECT file FROM cards WHERE id = 'kb_0001'").get() as Row).file), 'utf8'), /superseded_by:/);
      assert.equal(svc.expand('kb_0001', 1, bob).found, true, 'expand follows supersession');

      // the index can be rebuilt from disk and gives the same answers (cards are the source of truth)
      await kb.reindexAll();
      assert.equal((await svc.ask({ question: 'Orchestrator chạy bằng gì?' }, bob)).card_id, merged.card_id);
    } finally {
      env.cleanup();
    }
  });

  it('invalid LLM output is retried a limited number of times, then moved to failed/', async () => {
    const env = await testApp({ runner: new MockRunner(() => 'garbage, not JSON') });
    try {
      env.app.service.publishResult({ question: 'Một việc nào đó', result: 'kết quả nào đó' }, bob);
      for (let i = 0; i < 3; i++) await curateInbox(env.app.kb);
      assert.equal(inboxFiles(env.app.kb).length, 0);
      assert.equal(files(env.app.kb.cfg.inboxDir, 'failed').length, 1);
    } finally {
      env.cleanup();
    }
  });

  it('hitting the usage limit leaves the inbox untouched', async () => {
    const env = await testApp({
      runner: new MockRunner(() => {
        throw new RateLimitError();
      }),
    });
    try {
      env.app.service.publishResult({ question: 'Một việc nào đó', result: 'kết quả nào đó' }, bob);
      const s = await curateInbox(env.app.kb);
      assert.equal(s.processed, 0);
      assert.equal(inboxFiles(env.app.kb).length, 1);
      const left = JSON.parse(fs.readFileSync(path.join(env.app.kb.cfg.inboxDir, inboxFiles(env.app.kb)[0]), 'utf8'));
      assert.equal(left.attempts, undefined, 'a rate limit is not the submission’s fault');
    } finally {
      env.cleanup();
    }
  });

  it('an item the LLM forgot to decide is retried, not lost', async () => {
    const env = await testApp({ runner: new MockRunner(() => JSON.stringify({ decisions: [] })) });
    try {
      env.app.service.publishResult({ question: 'Một việc nào đó', result: 'kết quả nào đó' }, bob);
      await curateInbox(env.app.kb);
      assert.equal(inboxFiles(env.app.kb).length, 1);
    } finally {
      env.cleanup();
    }
  });
});
