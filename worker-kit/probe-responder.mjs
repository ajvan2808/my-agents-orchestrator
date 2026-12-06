#!/usr/bin/env node
// Probe responder: lets the orchestrator ask THIS laptop's agent whether it knows something (step S3).
//
//   node worker-kit/probe-responder.mjs --url https://koa.example.com --token <token> --cwd ~/work/notes,~/work/repo
//
// - Connects OUT to the gateway (long-poll), so it works behind NAT/proxies; no inbound port.
// - Answers with one short, read-only headless call to YOUR agent, restricted to the --cwd directories:
//     --agent claude (default) | codex | agy        (see worker-kit/lib/agents.mjs for the exact commands)
// - Every answer is capped (probe.max_tokens) and counted against a daily token cap (--daily-cap-tokens).
//   The cap is checked BEFORE each call, so the last call can overshoot it once; after that it replies
//   "no knowledge" (cheap) instead of staying silent. Nothing relevant found => also "no knowledge".
// - Opt-in: run it only if you want to help; stop it any time.
//
// Options: --url --token --cwd <dir[,dir…]> [--agent claude|codex|agy] [--daily-cap-tokens 20000] [--model <name>]
//          [--bin <path to the agent CLI>] [--wait-ms 25000] [--state-dir ~/.koa-probe] [--once]
// Notes:   codex: only the first --cwd directory is used (its --add-dir would grant write access). codex reports no token usage
//          in plain mode, so its cost is estimated (chars/4) and undercounts. agy has no read-only flag: headless agy denies
//          anything that needs approval, and the directory must be trusted (run `agy` once there).

import { spawn } from 'node:child_process';
import { AGENT_IDS, probeCommand } from './lib/agents.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (n) => argv.includes(`--${n}`);

const base = (opt('url', process.env.KOA_URL ?? process.env.KB_URL) ?? '').replace(/\/+$/, '').replace(/\/mcp$/, '');
const token = opt('token', process.env.KOA_TOKEN ?? process.env.KB_TOKEN);
const dirs = (opt('cwd', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((d) => path.resolve(d.replace(/^~(?=$|\/)/, os.homedir())));
const cap = Number(opt('daily-cap-tokens', 20000));
const agent = opt('agent', 'claude');
const model = opt('model'); // claude defaults to haiku inside the adapter; codex/agy use their own default
const bin = opt('bin', opt('claude-bin')); // --claude-bin kept as an alias
const waitMs = Number(opt('wait-ms', 25000));
const stateDir = path.resolve(opt('state-dir', path.join(os.homedir(), '.koa-probe')).replace(/^~(?=$|\/)/, os.homedir()));
const once = flag('once');

if (!base || !token || dirs.length === 0 || flag('help') || !AGENT_IDS.includes(agent)) {
  console.error(`usage: node worker-kit/probe-responder.mjs --url <https://host> --token <token> --cwd <dir[,dir]> [--agent ${AGENT_IDS.join('|')}] [--daily-cap-tokens 20000] [--model <name>] [--once]`);
  process.exit(flag('help') ? 0 : 2);
}
for (const d of dirs) if (!fs.existsSync(d)) { console.error(`--cwd directory does not exist: ${d}`); process.exit(2); }

const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- daily budget ----------
const usageFile = () => path.join(stateDir, `usage-${new Date().toISOString().slice(0, 10)}.json`);
const used = () => { try { return JSON.parse(fs.readFileSync(usageFile(), 'utf8')).tokens ?? 0; } catch { return 0; } };
const addUsed = (n) => { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(usageFile(), JSON.stringify({ tokens: used() + n })); };

// ---------- gateway calls ----------
const call = async (p, body, timeoutMs = waitMs + 15000) => {
  const r = await fetch(base + p, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 401) { log('gateway rejected the token (401); exiting'); process.exit(1); }
  return { ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) };
};

// ---------- answering ----------
function runAgent(question, maxTokens, timeoutMs) {
  return new Promise((resolve) => {
    const cmd = probeCommand(agent, { question, maxTokens, dirs, model, bin });
    const child = spawn(cmd.bin, cmd.args, { cwd: cmd.cwd, stdio: [cmd.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => { clearTimeout(timer); resolve(cmd.parse(out)); });
    if (cmd.stdin !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(cmd.stdin);
    }
  });
}

async function handle(probe) {
  const left = new Date(probe.deadline).getTime() - Date.now();
  if (left < 3000) return log(`probe ${probe.id.slice(0, 8)} expired, skipping`);
  if (used() >= cap) {
    log(`daily cap reached (${used()}/${cap} tokens): answering no_knowledge`);
    return call('/probe/answer', { probe_id: probe.id, no_knowledge: true }, 15000);
  }
  log(`probe ${probe.id.slice(0, 8)}: ${probe.question.slice(0, 80)}`);
  const r = await runAgent(probe.question, probe.max_tokens, Math.min(left - 1500, 90000));
  if (r) addUsed(r.tokens);
  const none = !r || !r.text || /^NO_KNOWLEDGE\b/i.test(r.text);
  const res = await call('/probe/answer', none ? { probe_id: probe.id, no_knowledge: true } : { probe_id: probe.id, answer: r.text }, 15000);
  log(none ? 'replied: no knowledge' : `replied (${r.text.length} chars, ${r.tokens} tokens used today: ${used()}/${cap})`, res.ok ? '' : `(gateway said ${res.status})`);
}

let backoff = 1000;
log(`probe responder (${agent}) -> ${base}  dirs=${dirs.join(',')}  cap=${cap} tokens/day`);
for (;;) {
  try {
    const { ok, status, json } = await call('/probe/poll', { wait_ms: waitMs });
    if (!ok) throw new Error(`poll failed with HTTP ${status}`);
    backoff = 1000;
    for (const p of json.probes ?? []) await handle(p);
  } catch (e) {
    log(`poll error: ${e.message}; retrying in ${Math.round(backoff / 1000)}s`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 60000);
  }
  if (once) break;
}
