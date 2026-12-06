#!/usr/bin/env node
// Install the koa worker kit for one or more agents.
//
// Only prompts about ONE project should use the koa, so the default is a PER-PROJECT install:
//
//   node worker-kit/install.mjs --agent claude --dir ~/work/billing --project billing \
//        --topic "dự án Billing: kiến trúc, API nội bộ, quy ước" --url https://koa.example.com/mcp --token <token>
//
//   --dir <path>        the project directory (required unless --scope user). Everything is written THERE, so the koa tools
//                       exist only when your agent is opened in that directory; other directories are untouched.
//   --project <name>    bind the connection to this KOA project: the session sees only that project's knowledge (+ shared)
//                       and everything it publishes belongs to it. The token must have access to the project.
//   --topic "<text>"    what the koa covers. Written into the skill/rules so the agent skips the koa for unrelated prompts.
//   --share             write rules/skill as normal project files meant to be committed (default: personal files that are
//                       kept out of git via .git/info/exclude).  --with-rules  ALSO write the skill and a rules block (CLAUDE.local.md / AGENTS.md);
//                       by default only the MCP connection and its permissions are installed.
//
//   --scope user        old behaviour: install globally, the koa tools are available in every project.
//   --agent <claude|codex|agy|auto|generic|a,b>   (default claude)
//
// Undo an install with the same arguments plus --uninstall (add --block-web if you used it). For a list of folders prefer worker-kit/koa.mjs.
// Other options: --dry-run  --no-mcp  --token-in-config (codex)  --centralize (stronger "do not web-search" wording)
//   --block-web (hard-block the agent's own web tools: claude deny list / codex web_search; blocks ALL prompts in scope)
//   --claude-dir <dir> / --codex-dir <dir> (user scope only)
// Idempotent. Optional and separate: worker-kit/probe-responder.mjs lets the orchestrator ask THIS laptop's agent (S3).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchProfile } from './lib/profile.mjs';
import { AGENT_IDS, INSTALLERS, UNINSTALLERS, detectAgents, makeIo, renderSkill, scopeText } from './lib/agents.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const usage = () =>
  console.log(
    'usage: node worker-kit/install.mjs --agent <claude|codex|agy|auto|generic|a,b> --dir <project dir> [--project <koa project>] [--topic "<scope>"]\n' +
      '                                   --url <https://host/mcp> --token <token>\n' +
      '       (global install instead of per-project: --scope user)\n' +
      '       [--with-rules] [--share] [--centralize] [--block-web] [--no-mcp] [--token-in-config] [--dry-run] [--claude-dir <dir>] [--codex-dir <dir>]',
  );

if (flag('help')) {
  usage();
  process.exit(0);
}

const dry = flag('dry-run');
const url = opt('url');
const token = opt('token', process.env.KOA_TOKEN || process.env.KB_TOKEN);
const noMcp = flag('no-mcp');
const tokenInConfig = flag('token-in-config');
const agentArg = opt('agent', 'claude');
const scope = opt('scope', 'project');
if (!['project', 'user'].includes(scope)) {
  console.error('--scope must be "project" (default) or "user"');
  process.exit(2);
}

let agents;
if (agentArg === 'auto') {
  agents = detectAgents();
  if (!agents.length) {
    console.error(`no supported agent found on PATH (looked for: ${AGENT_IDS.join(', ')}). Use --agent generic to print manual instructions.`);
    process.exit(2);
  }
  console.log(`detected: ${agents.join(', ')}`);
} else {
  agents = agentArg.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = agents.filter((a) => ![...AGENT_IDS, 'generic'].includes(a));
  if (bad.length || !agents.length) {
    console.error(`unknown agent: ${bad.join(', ') || '(none)'}; choose from ${[...AGENT_IDS, 'generic', 'auto'].join(', ')}`);
    process.exit(2);
  }
}

// codex in the default (env var) mode never needs the token on disk, and generic only prints placeholders
const needsToken = !noMcp && agents.some((a) => a === 'claude' || a === 'agy' || (a === 'codex' && tokenInConfig));
if (!url || (needsToken && !token)) {
  usage();
  process.exit(2);
}

// project scope writes into a directory, so it must be named explicitly (never guess from the current directory)
let dir;
if (scope === 'project' && agents.some((a) => a !== 'generic')) {
  const d = opt('dir');
  if (!d) {
    console.error('Cài theo dự án cần --dir <thư mục dự án> (hoặc dùng --scope user để cài toàn cục).');
    process.exit(2);
  }
  dir = path.resolve(d.replace(/^~(?=$|\/)/, process.env.HOME ?? ''));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`--dir không phải thư mục tồn tại: ${dir}`);
    process.exit(2);
  }
  if (dir === path.resolve(process.env.HOME ?? '/') || dir === path.parse(dir).root) console.log(`Cảnh báo: ${dir} là thư mục rất rộng; cài ở đây gần như toàn cục.`);
}

const io = makeIo({ dry, log: (m) => console.log(m) });
const ctx = {
  url, token, noMcp, tokenInConfig, scope, dir,
  kbProject: opt('project'),
  topic: opt('topic'),
  share: flag('share'),
  withRules: flag('with-rules'), // default: MCP + permissions only; the profile reaches the agent through the MCP server's instructions
  centralize: flag('centralize'),
  blockWeb: flag('block-web'),
  claudeDir: opt('claude-dir') ? path.resolve(opt('claude-dir')) : undefined,
  codexDir: opt('codex-dir') ? path.resolve(opt('codex-dir')) : undefined,
};
const pf = await fetchProfile(url, token);
ctx.profile = pf.profile;
ctx.profileUnknown = !!pf.error && pf.error !== 'no url/token';
if (pf.profile) console.log(`Hồ sơ dự án từ orchestrator: "${pf.profile.name}"`);
ctx.skill = renderSkill(fs.readFileSync(path.join(here, 'skills/koa-research/SKILL.md'), 'utf8'), ctx);
console.log(scope === 'project' ? `Cài theo dự án: ${dir ?? '(generic)'}${ctx.kbProject ? `  ·  KOA project: ${ctx.kbProject}` : ''}` : 'Cài toàn cục (--scope user): koa có mặt ở mọi dự án.');
console.log(`Phạm vi của koa: ${scopeText(ctx)}`);

let failed = 0;
const allNotes = [];
const table = flag('uninstall') ? UNINSTALLERS : INSTALLERS;
for (const a of agents) {
  console.log(`\n== ${a}${flag('uninstall') ? ' (uninstall)' : ''}`);
  if (!table[a]) continue;
  try {
    const { notes } = table[a](io, ctx);
    for (const n of notes) allNotes.push(`[${a}] ${n}`);
  } catch (e) {
    failed++;
    console.error(`[${a}] FAILED: ${e instanceof Error ? e.message : e}`);
  }
}

if (allNotes.length) console.log('\nNext steps:\n' + allNotes.map((n) => `  - ${n}`).join('\n'));
console.log(dry ? '\nDry run complete, nothing written.' : failed ? `\n${failed} agent(s) failed.` : '\nDone.');
process.exit(failed ? 1 : 0);
