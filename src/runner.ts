import { spawn } from 'node:child_process';

export interface LlmRequest {
  purpose: string;
  prompt: string;
  system?: string;
  /** '' list = no tools at all (cheapest: tool definitions are not sent). */
  tools?: string[];
  model?: string;
  timeoutMs?: number;
  cwd?: string;
  /** Extra directories the tools may read (only meaningful with tools). */
  addDirs?: string[];
}

export interface LlmResponse {
  text: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  model?: string;
}

export class RateLimitError extends Error {
  constructor(msg = 'LLM usage limit reached') {
    super(msg);
    this.name = 'RateLimitError';
  }
}

export interface Runner {
  run(req: LlmRequest): Promise<LlmResponse>;
}

const RATE_LIMIT = /(rate.?limit|usage limit|limit reached|too many requests|\b429\b|overloaded|quota|credit balance)/i;

/** Runs the orchestrator through the Claude Code CLI in headless mode (`claude -p`). Auth is whatever the CLI already has (login or ANTHROPIC_API_KEY). */
export class ClaudeCliRunner implements Runner {
  /**
   * lean (default): replace Claude Code's own system prompt with ours and ignore user settings/MCP/slash commands.
   * Measured: ~4.4k -> ~1.2k input tokens per call, and the orchestrator no longer depends on the operator's
   * hooks / CLAUDE.md / MCP servers. Disable with KOA_CLI_LEAN=0 (or KB_CLI_LEAN=0) if a tool-heavy prompt needs the default one.
   */
  constructor(
    private bin = 'claude',
    private env: NodeJS.ProcessEnv = process.env,
    private lean = (process.env.KOA_CLI_LEAN ?? process.env.KB_CLI_LEAN) !== '0',
  ) {}

  run(req: LlmRequest): Promise<LlmResponse> {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', (req.tools ?? []).join(',')];
    if (req.tools?.length) args.push('--allowedTools', req.tools.join(','));
    if (req.addDirs?.length) args.push('--add-dir', ...req.addDirs);
    if (req.model) args.push('--model', req.model);
    if (this.lean) args.push('--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands');
    if (req.system) args.push(this.lean ? '--system-prompt' : '--append-system-prompt', req.system);
    const timeoutMs = req.timeoutMs ?? 120_000;

    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { cwd: req.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(new Error(`claude CLI timed out after ${timeoutMs}ms (${req.purpose})`)));
      }, timeoutMs);

      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => finish(() => reject(new Error(`cannot run "${this.bin}": ${e.message}`))));
      child.on('close', (code) =>
        finish(() => {
          let j: Record<string, any> | null = null;
          try {
            j = JSON.parse(out);
          } catch {
            /* not JSON */
          }
          const text = typeof j?.result === 'string' ? j.result : '';
          if (code !== 0 || !j || j.is_error) {
            const msg = `${text} ${j?.api_error_status ?? ''} ${err} ${out}`.slice(0, 600);
            return reject(RATE_LIMIT.test(msg) ? new RateLimitError(msg.trim()) : new Error(`claude CLI failed (exit ${code}): ${msg.trim()}`));
          }
          const u = j.usage ?? {};
          resolve({
            text,
            costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : undefined,
            inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            outputTokens: u.output_tokens,
            durationMs: Number(j.duration_ms ?? 0),
            model: j.modelUsage ? Object.keys(j.modelUsage)[0] : undefined,
          });
        }),
      );
      child.stdin.on('error', () => {
        /* process may exit before reading stdin; handled by close */
      });
      child.stdin.end(req.prompt);
    });
  }
}

export interface CallInfo {
  purpose: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  durationMs: number;
  ok: boolean;
  error?: string;
}

/** FIFO queue with a concurrency cap (subscription limits are per time window, so keep it small) and a rate-limit circuit breaker. */
export class LlmQueue {
  private running = 0;
  private waiting: (() => void)[] = [];
  private blockedUntil = 0;

  constructor(
    private runner: Runner,
    private opts: { concurrency: () => number; onCall?: (c: CallInfo) => void; cooldownMs?: number },
  ) {}

  get blocked(): boolean {
    return Date.now() < this.blockedUntil;
  }

  private async acquire() {
    while (this.running >= Math.max(1, this.opts.concurrency())) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
  }
  private release() {
    this.running--;
    this.waiting.shift()?.();
  }

  async run(req: LlmRequest): Promise<LlmResponse> {
    if (this.blocked) throw new RateLimitError('LLM temporarily paused after hitting a usage limit');
    await this.acquire();
    const t0 = Date.now();
    try {
      const r = await this.runner.run(req);
      this.opts.onCall?.({ purpose: req.purpose, model: r.model ?? req.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: r.costUsd, durationMs: r.durationMs || Date.now() - t0, ok: true });
      return r;
    } catch (e) {
      if (e instanceof RateLimitError) this.blockedUntil = Date.now() + (this.opts.cooldownMs ?? 60_000);
      this.opts.onCall?.({ purpose: req.purpose, model: req.model, durationMs: Date.now() - t0, ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 300) });
      throw e;
    } finally {
      this.release();
    }
  }
}
