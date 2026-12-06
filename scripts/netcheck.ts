// Network self-test for the ORCHESTRATOR machine (the one behind the company proxy).
//   npm run netcheck
//   npm run netcheck -- --relay https://koa.example.com --token <worker-token> --hold 30
//
// 1. proxy environment as the gateway will see it
// 2. egress: can this machine reach what it needs (Anthropic API, git hosts, model hub, your sources)?
// 3. optional relay check: /healthz through the public relay, and whether a 30 s long-poll survives the path.
import { spawnSync } from 'node:child_process';
import { httpFetch } from '../src/net';

const argv = process.argv.slice(2);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const extra = argv.flatMap((a, i) => (a === '--url' ? [argv[i + 1]] : []));
const relay = opt('relay');
const token = opt('token') ?? process.env.KOA_TOKEN ?? process.env.KB_TOKEN;
const hold = Number(opt('hold') ?? 0);

const ok = (b: boolean) => (b ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m');
let failed = 0;

function hint(e: unknown): string {
  const m = String((e as { cause?: { code?: string; message?: string } })?.cause?.code ?? (e as Error)?.message ?? e);
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(m)) return `${m} -> the proxy re-signs TLS: set NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return `${m} -> DNS failed: is a proxy needed (HTTPS_PROXY)?`;
  if (/ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ECONNRESET/i.test(m)) return `${m} -> blocked or unreachable: ask IT to allow it, or route through the VPN`;
  return m;
}

async function probe(label: string, url: string, expect: (s: number) => boolean = () => true) {
  const t0 = Date.now();
  try {
    const r = await httpFetch(url, { method: 'GET', signal: AbortSignal.timeout(15_000) });
    const good = expect(r.status);
    if (!good) failed++;
    console.log(`${ok(good)} ${label.padEnd(34)} HTTP ${r.status}  ${Date.now() - t0}ms${r.status === 407 ? '  (proxy wants credentials: put them in HTTPS_PROXY)' : ''}`);
  } catch (e) {
    failed++;
    console.log(`${ok(false)} ${label.padEnd(34)} ${hint(e)}`);
  }
}

console.log('— proxy environment');
for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) {
  const v = process.env[k] ?? process.env[k.toLowerCase()];
  console.log(`  ${k.padEnd(20)} ${v ?? '(not set)'}`);
}

console.log('\n— claude CLI');
const v = spawnSync(process.env.KOA_CLAUDE_BIN ?? process.env.KOA_CLAUDE_BIN ?? process.env.KB_CLAUDE_BIN ?? 'claude', ['--version'], { encoding: 'utf8' });
const hasCli = v.status === 0;
if (!hasCli) failed++;
console.log(`${ok(hasCli)} claude --version ${hasCli ? v.stdout.trim() : '(not found: install Claude Code and run `claude login`, or set KOA_CLAUDE_BIN)'}`);

console.log('\n— egress (any HTTP status = reachable)');
await probe('Anthropic API', 'https://api.anthropic.com', (s) => s < 500);
await probe('GitHub (git sources)', 'https://github.com', (s) => s < 500);
await probe('Hugging Face (embedding models)', 'https://huggingface.co', (s) => s < 500);
for (const u of extra) await probe(`source: ${u.slice(0, 26)}`, u, (s) => s < 500);

if (relay) {
  console.log('\n— relay');
  await probe('relay /healthz', `${relay.replace(/\/$/, '')}/healthz`, (s) => s === 200);
  if (hold > 0) {
    if (!token) {
      console.log(`${ok(false)} --hold needs --token (a worker token)`);
      failed++;
    } else {
      console.log(`  holding a long-poll for ${hold}s (the probe channel uses this)…`);
      const t0 = Date.now();
      try {
        const r = await httpFetch(`${relay.replace(/\/$/, '')}/probe/poll`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ wait_ms: Math.min(hold, 30) * 1000 }), signal: AbortSignal.timeout((hold + 20) * 1000) });
        const secs = (Date.now() - t0) / 1000;
        const good = r.status === 200 && secs >= Math.min(hold, 30) - 2;
        if (!good) failed++;
        console.log(`${ok(good)} long-poll returned HTTP ${r.status} after ${secs.toFixed(1)}s ${good ? '' : '(cut short: a proxy/LB in between has a shorter idle timeout)'}`);
      } catch (e) {
        failed++;
        console.log(`${ok(false)} long-poll failed: ${hint(e)}`);
      }
    }
  }
}

console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
