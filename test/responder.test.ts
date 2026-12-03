import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Row } from '../src/db';
import { MockRunner, listen, synthReply, testApp, until } from './helpers';

const alice = { name: 'alice', projects: ['alpha'] };

/** A stand-in for `claude`: reads the prompt on stdin, prints the CLI's JSON envelope. */
function fakeClaude(dir: string): string {
  const file = path.join(dir, 'fake-claude.sh');
  fs.writeFileSync(
    file,
    `#!/bin/sh
in=$(cat)
case "$in" in
  *unknownthing*) r="NO_KNOWLEDGE" ;;
  *) r="Theo ghi chú trên máy bob: dùng cổng 4100." ;;
esac
printf '{"type":"result","is_error":false,"result":"%s","usage":{"input_tokens":10,"output_tokens":5}}' "$r"
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function startResponder(base: string, dir: string, state: string, cap: number): ChildProcess {
  fs.mkdirSync(state, { recursive: true });
  return spawn(process.execPath, ['worker-kit/probe-responder.mjs', '--url', base, '--token', 'tok-bob', '--cwd', dir, '--claude-bin', fakeClaude(dir), '--state-dir', state, '--wait-ms', '2000', '--daily-cap-tokens', String(cap)], { stdio: ['ignore', 'ignore', 'ignore'] });
}

describe('probe responder (worker-kit) against a live gateway', () => {
  it('answers probes, replies no_knowledge when it has none, and honours the daily token cap', async () => {
    const runner = new MockRunner((req) => (req.purpose === 'synth-s3' ? synthReply({ l0: 'Dịch vụ dùng cổng 4100 theo ghi chú của bob.', citations: [{ ref: 'P1' }] }) : synthReply({ sufficient: false, l0: '' })));
    const env = await testApp({ runner });
    env.app.kb.settings.setMany({ s4_enabled: false, probe_wait_ms: 25000 });
    const srv = await listen(env.app);
    const dir = path.join(env.tmp, 'notes');
    fs.mkdirSync(dir);
    const state = path.join(env.tmp, 'state');
    let child: ChildProcess | null = null;
    try {
      // --- A: normal operation
      child = startResponder(srv.base, dir, state, 1000);
      await until(() => env.app.kb.lastPoll.has('bob'), 20000);

      const known = await env.app.service.ask({ question: 'Dịch vụ thanh toán nghe ở cổng nào' }, alice);
      assert.equal(known.tier, 'S3');
      assert.equal(known.origin, 'worker_probe');
      assert.match(runner.calls.find((c) => c.purpose === 'synth-s3')!.prompt, /cổng 4100/);

      const unknown = await env.app.service.ask({ question: 'Cho hỏi về unknownthing xyz' }, alice);
      assert.equal(unknown.status, 'miss');
      const noKnow = env.app.kb.db.prepare('SELECT COUNT(*) c FROM probe_answers WHERE no_knowledge = 1').get() as Row;
      assert.equal(noKnow.c, 1);

      const usage = fs.readdirSync(state).find((f) => f.startsWith('usage-'))!;
      assert.equal(JSON.parse(fs.readFileSync(path.join(state, usage), 'utf8')).tokens, 30, 'two calls x 15 tokens counted');
      child.kill();
      child = null;

      // --- B: daily cap already used up: it must still reply (cheaply) so the asker is not left hanging
      fs.writeFileSync(path.join(state, usage), JSON.stringify({ tokens: 99999 }));
      child = startResponder(srv.base, dir, state, 100);
      await sleep0(300);
      await until(() => env.app.kb.lastPoll.has('bob'), 20000);
      const capped = await env.app.service.ask({ question: 'Một câu hỏi khác mà bob có thể trả lời được' }, alice);
      assert.equal(capped.status, 'miss', 'over the cap: no answer from bob');
      const last = env.app.kb.db.prepare('SELECT worker, no_knowledge, text FROM probe_answers ORDER BY id DESC LIMIT 1').get() as Row;
      assert.deepEqual({ worker: last.worker, no: last.no_knowledge, text: last.text }, { worker: 'bob', no: 1, text: '' });
      assert.equal(JSON.parse(fs.readFileSync(path.join(state, usage), 'utf8')).tokens, 99999, 'no tokens spent over the cap');
    } finally {
      child?.kill();
      await srv.close();
      env.cleanup();
    }
  });

  it('refuses to start without the required options', async () => {
    const r = await new Promise<number | null>((resolve) => {
      const c = spawn(process.execPath, ['worker-kit/probe-responder.mjs'], { stdio: 'ignore' });
      c.on('close', resolve);
    });
    assert.equal(r, 2);
  });
});

const sleep0 = (ms: number) => new Promise((r) => setTimeout(r, ms));
