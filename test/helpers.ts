import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type App, createApp } from '../src/app';
import { type Config, loadConfig, parseTokens } from '../src/config';
import type { LlmRequest, LlmResponse, Runner } from '../src/runner';

export const alice = { name: 'alice', projects: ['alpha'] };
export const bob = { name: 'bob', projects: [] as string[] };

/** Scripted LLM: handler returns the reply text (or throws). Counts calls so tests can assert "no LLM was used". */
export class MockRunner implements Runner {
  calls: LlmRequest[] = [];
  constructor(public handler: (req: LlmRequest, n: number) => string | Promise<string> = () => { throw new Error('LLM must not be called in this test'); }) {}
  async run(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const text = await this.handler(req, this.calls.length);
    return { text, durationMs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.001 };
  }
}

export const synthReply = (o: Partial<{ sufficient: boolean; confidence: number; l0: string; l1: string; l2: string; tags: string[]; aliases: string[]; volatility: string; missing: string; citations: { ref: string; quote?: string }[] }> = {}) =>
  JSON.stringify({ sufficient: true, confidence: 0.8, l0: 'Đáp án thử nghiệm.', l1: 'Chi tiết thử nghiệm.', l2: '', tags: ['test'], aliases: [], volatility: 'slow', citations: [], ...o });

export interface TestEnv {
  app: App;
  runner: MockRunner;
  tmp: string;
  root: string;
  cfgTokens: string;
  cleanup(): void;
}

export async function testApp(o: { runner?: MockRunner; admin?: string; tokens?: string; cfg?: Partial<Config> } = {}): Promise<TestEnv> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
  const root = path.join(tmp, 'knowledge');
  fs.cpSync(path.resolve('test/fixtures/cards'), path.join(root, 'cards'), { recursive: true });
  const tokens = o.tokens ?? 'alice:tok-alice:alpha,bob:tok-bob';
  const cfg = loadConfig({}, {
    root,
    dbFile: path.join(tmp, 'index.db'),
    inboxDir: path.join(tmp, 'inbox'),
    dataDir: path.join(tmp, 'data'),
    tokens: parseTokens(tokens),
    adminToken: o.admin ?? '',
    embedder: 'hash',
    ...o.cfg,
  });
  const runner = o.runner ?? new MockRunner();
  const app = createApp(cfg, { runner });
  await app.start();
  app.kb.settings.setMany({ agent_search: false }); // tests exercise the retrieval ladder; agent search has its own tests
  return { app, runner, tmp, root, cfgTokens: tokens, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

export const listen = async (app: App): Promise<{ base: string; close(): Promise<void> }> => {
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const port = (app.server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => app.server.close(() => r())) };
};

export const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
