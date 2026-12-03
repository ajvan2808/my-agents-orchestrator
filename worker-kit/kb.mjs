#!/usr/bin/env node
// kb: choose which of YOUR project folders use the team's orchestrator.
//
// Only an agent (Claude Code / Codex / Antigravity) started inside a registered folder, or below it, gets the kb MCP tools and
// calls the orchestrator. Everywhere else nothing changes: no MCP server, no rules, no extra tokens.
//
//   node worker-kit/kb.mjs init   --url https://kb.example.com/mcp --token <token> [--agent claude,codex,agy|auto]
//   node worker-kit/kb.mjs add    ~/work/billing --project billing --topic "Billing: API thanh toán, quy ước" [--agent claude]
//   node worker-kit/kb.mjs list
//   node worker-kit/kb.mjs doctor                      check gateway, token, project access and every registered folder
//   node worker-kit/kb.mjs sync                        re-apply everything (after changing url/token, or an agent upgrade)
//   node worker-kit/kb.mjs remove ~/work/billing [--agent codex]    undo it for a folder (or one agent in it)
//
// add/remove/sync accept --dry-run. `add` options: --project <kb project> --topic "<scope>" --agent <a,b|auto> --share
//   --with-rules (also write a skill and rules block; default is MCP only) --no-rules --share --centralize --block-web --token-in-config (codex).  Everything `add` does is described in docs/SETUP.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_IDS, INSTALLERS, UNINSTALLERS, detectAgents, excludeEntries, hasBin, makeIo, renderSkill, scopeText, setGitExcludes, verifyInstall,
} from './lib/agents.mjs';
import { fetchProfile } from './lib/profile.mjs';
import { canonical, configPath, dropFolder, findFolder, loadConfig, saveConfig, upsertFolder } from './lib/registry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
const flag = (n) => rest.includes(`--${n}`);
const opt = (n, d) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[i + 1] : d;
};
const positional = () => rest.find((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && !BOOL.has(rest[i - 1].slice(2))));
const BOOL = new Set(['share', 'no-rules', 'centralize', 'block-web', 'token-in-config', 'dry-run', 'no-save-token', 'json']);
const die = (m, code = 2) => {
  console.error(m);
  process.exit(code);
};
const tokenOf = (cfg) => process.env.KB_TOKEN || cfg.token || '';

// The orchestrator's project profile (what the project is, when to use / not use the kb). One fetch per command.
let PROFILE = { profile: null, configured: false, error: null };
async function loadProfile(cfg, { quiet = false } = {}) {
  const r = await fetchProfile(cfg.url, tokenOf(cfg));
  const say = (m) => !quiet && console.log(m);
  if (r.profile) {
    cfg.profile = r.profile; // remember the last profile we could read
    PROFILE = r;
    say(`Hồ sơ dự án từ orchestrator: "${r.profile.name}" (skill và quy tắc của agent dựa trên hồ sơ này)`);
  } else if (!r.error) {
    delete cfg.profile; // the orchestrator answered: it has no profile (or the admin removed it)
    PROFILE = r;
    say('Orchestrator chưa khai báo hồ sơ dự án; dùng hướng dẫn chung. Quản trị khai báo ở dashboard, tab Project, rồi worker chạy "kb sync".');
  } else if (cfg.profile) {
    // cannot ask right now (no token for this agent, or the gateway is down): keep the last known guidance instead of downgrading it
    PROFILE = { profile: cfg.profile, configured: true, error: null };
    if (r.error !== 'no url/token') say(`Không hỏi được orchestrator (${r.error}); dùng hồ sơ dự án "${cfg.profile.name}" đã lưu lần trước.`);
  } else {
    PROFILE = r;
    if (r.error !== 'no url/token') say(`Cảnh báo: không lấy được hồ sơ dự án (${r.error}); dùng hướng dẫn chung. Chạy "kb sync" khi gateway sẵn sàng.`);
  }
}

const io = () => makeIo({ dry: flag('dry-run'), log: (m) => console.log(`  ${m}`) });

function agentsFrom(spec, fallback) {
  const v = spec ?? fallback ?? 'auto';
  const list = Array.isArray(v) ? v : v === 'auto' ? detectAgents() : String(v).split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((a) => !AGENT_IDS.includes(a));
  if (bad.length) die(`agent không hỗ trợ: ${bad.join(', ')} (chọn: ${AGENT_IDS.join(', ')}, auto)`);
  return [...new Set(list)];
}

const needsToken = (agent, f) => agent === 'claude' || agent === 'agy' || (agent === 'codex' && f.tokenInConfig);

function ctxOf(cfg, f) {
  const c = {
    url: cfg.url, token: tokenOf(cfg), scope: 'project', dir: f.dir, kbProject: f.project, topic: f.topic,
    share: !!f.share, withRules: !!f.withRules, centralize: !!f.centralize, blockWeb: !!f.blockWeb, tokenInConfig: !!f.tokenInConfig, noMcp: false,
    profile: PROFILE.profile, profileUnknown: !!PROFILE.error,
  };
  c.skill = renderSkill(fs.readFileSync(path.join(here, 'skills/kb-research/SKILL.md'), 'utf8'), c);
  return c;
}

/** Install (or re-apply) the given agents in a folder. Returns the agents that succeeded. */
function applyFolder(cfg, f, agents) {
  const ok = [];
  const out = io();
  for (const a of agents) {
    console.log(`\n[${a}] ${f.dir}`);
    if (needsToken(a, f) && !tokenOf(cfg)) {
      console.error(`  FAILED: cần token. Chạy "kb init --token …" hoặc đặt KB_TOKEN.`);
      continue;
    }
    try {
      const { notes } = INSTALLERS[a](out, ctxOf(cfg, f));
      for (const n of notes) console.log(`  → ${n}`);
      ok.push(a);
    } catch (e) {
      console.error(`  FAILED: ${e instanceof Error ? e.message : e}`);
    }
  }
  return ok;
}

function requireConfig() {
  const cfg = loadConfig();
  if (!cfg.url) die('Chưa có cấu hình. Chạy trước: node worker-kit/kb.mjs init --url <https://host/mcp> --token <token>');
  return cfg;
}

const usage = () =>
  console.log(
    [
      'kb: chọn thư mục dự án nào dùng orchestrator',
      '  init   --url <https://host/mcp> [--token <t>] [--agent claude,codex,agy|auto] [--no-save-token]',
      '  add    <thư mục> [--project <tên>] [--topic "<phạm vi>"] [--agent a,b] [--with-rules] [--no-rules] [--share] [--centralize] [--block-web] [--token-in-config] [--dry-run]',
      '  list   [--json]',
      '  doctor',
      '  sync   [--dry-run]',
      '  remove <thư mục> [--agent a] [--dry-run]',
    ].join('\n'),
  );

switch (cmd) {
  case 'init': {
    const cfg = loadConfig();
    const url = opt('url', cfg.url);
    if (!url) die('init cần --url <https://host/mcp>');
    try {
      new URL(url);
    } catch {
      die(`URL không hợp lệ: ${url}`);
    }
    if (cfg.url && cfg.url !== url) delete cfg.profile; // a different orchestrator: its profile is not ours
    cfg.url = url;
    const t = opt('token', process.env.KB_TOKEN);
    if (t && !flag('no-save-token')) cfg.token = t;
    if (opt('agent')) cfg.agents = opt('agent') === 'auto' ? 'auto' : agentsFrom(opt('agent'));
    saveConfig(cfg);
    console.log(`Đã lưu ${configPath()} (chmod 600)${cfg.token ? ': có chứa token, giữ file này riêng tư' : ': chưa lưu token (dùng biến KB_TOKEN khi chạy add/sync)'}.`);
    console.log(`Gateway: ${cfg.url} · agent mặc định: ${Array.isArray(cfg.agents) ? cfg.agents.join(', ') : 'tự phát hiện trên PATH'}`);
    console.log(cfg.folders.length ? 'Đổi URL/token xong thì chạy:  node worker-kit/kb.mjs sync' : 'Tiếp theo:  node worker-kit/kb.mjs add <thư-mục-dự-án> --project <tên> --topic "<phạm vi>"');
    break;
  }

  case 'add': {
    const cfg = requireConfig();
    const d = positional();
    if (!d) die('add cần thư mục dự án: kb add <thư mục> [--project …]');
    const dir = canonical(d.replace(/^~(?=$|\/)/, process.env.HOME ?? ''));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`không phải thư mục tồn tại: ${dir}`);
    if (dir === canonical(process.env.HOME ?? '/') || dir === path.parse(dir).root) die('Từ chối đăng ký thư mục home hoặc thư mục gốc: kb sẽ có mặt ở gần như mọi nơi. Chọn thư mục của một dự án cụ thể.');
    await loadProfile(cfg);
    const prev = findFolder(cfg, dir);
    const f = {
      dir,
      project: opt('project', prev?.project),
      topic: opt('topic', prev?.topic),
      agents: [],
      share: flag('share') || !!prev?.share,
      // lean by default: only the MCP connection + permissions. --with-rules also writes the skill and a rules block; --no-rules goes back to lean
      withRules: flag('no-rules') ? false : flag('with-rules') || !!prev?.withRules,
      centralize: flag('centralize') || !!prev?.centralize,
      blockWeb: flag('block-web') || !!prev?.blockWeb,
      tokenInConfig: flag('token-in-config') || !!prev?.tokenInConfig,
      added: prev?.added ?? new Date().toISOString(),
    };
    const want = agentsFrom(opt('agent'), prev?.agents ?? cfg.agents);
    if (!want.length) die('Không tìm thấy agent nào trên PATH (claude, codex, agy). Cài agent hoặc chỉ định --agent.');
    console.log(`Đăng ký thư mục: ${dir}${f.project ? `  ·  KB project: ${f.project}` : ''}`);
    console.log(`Phạm vi của kb: ${scopeText({ topic: f.topic, kbProject: f.project })}`);
    const ok = applyFolder(cfg, f, want);
    if (!flag('dry-run')) {
      f.agents = [...new Set([...(prev?.agents ?? []), ...ok])];
      if (f.agents.length) {
        upsertFolder(cfg, f);
        saveConfig(cfg);
      }
    }
    console.log(flag('dry-run') ? '\nDry run: chưa ghi gì.' : ok.length ? `\nXong. Mở ${ok.join('/')} TRONG ${dir} (hoặc thư mục con) để dùng; nơi khác không bị ảnh hưởng.` : '\nKhông cài được agent nào.');
    process.exit(ok.length === want.length ? 0 : 1);
    break;
  }

  case 'list': {
    const cfg = loadConfig();
    if (flag('json')) {
      console.log(JSON.stringify(cfg.folders, null, 2));
      break;
    }
    if (!cfg.folders.length) {
      console.log('Chưa đăng ký thư mục nào. Thêm bằng:  node worker-kit/kb.mjs add <thư-mục-dự-án> --project <tên>');
      break;
    }
    for (const f of cfg.folders) {
      console.log(`${fs.existsSync(f.dir) ? '✓' : '✗ (không còn tồn tại)'} ${f.dir}`);
      console.log(`    agent: ${f.agents.join(', ') || '-'}  ·  project: ${f.project ?? '(không gắn project)'}${f.withRules ? '  ·  có skill/quy tắc' : ''}${f.share ? '  ·  chia sẻ qua git' : ''}`);
      console.log(`    phạm vi: ${scopeText({ topic: f.topic, kbProject: f.project })}`);
    }
    console.log(`\nGateway: ${cfg.url || '(chưa cấu hình)'}`);
    break;
  }

  case 'doctor': {
    const cfg = loadConfig();
    let bad = 0;
    const line = (ok, msg) => {
      if (!ok) bad++;
      console.log(`${ok ? '✓' : '✗'} ${msg}`);
    };
    line(!!cfg.url, `cấu hình ${configPath()}${cfg.url ? '' : ' (chạy kb init)'}`);
    if (!cfg.url) process.exit(1);
    const base = new URL(cfg.url);
    base.search = '';
    base.pathname = base.pathname.replace(/\/mcp\/?$/, '') + '/healthz';
    try {
      const r = await fetch(base, { signal: AbortSignal.timeout(8000) });
      line(r.ok, `gateway ${base.origin} trả HTTP ${r.status}`);
    } catch (e) {
      line(false, `gateway ${base.origin} không kết nối được (${e.cause?.code ?? e.message})`);
    }
    await loadProfile(cfg, { quiet: true });
    if (PROFILE.profile) line(true, `hồ sơ dự án: "${PROFILE.profile.name}"`);
    else if (PROFILE.error && PROFILE.error !== 'no url/token') line(false, `không lấy được hồ sơ dự án (${PROFILE.error})`);
    else if (!PROFILE.error) console.log('- orchestrator chưa khai báo hồ sơ dự án (dashboard, tab Project): worker nhận hướng dẫn chung');
    const token = tokenOf(cfg);
    const projects = [...new Set(cfg.folders.map((f) => f.project ?? ''))];
    for (const p of projects.length ? projects : ['']) {
      if (!token) {
        console.log(`- token: chưa có (kb init --token … hoặc KB_TOKEN); bỏ qua kiểm tra${p ? ` project "${p}"` : ''}`);
        continue;
      }
      const u = new URL(cfg.url);
      if (p) u.searchParams.set('project', p);
      try {
        const r = await fetch(u, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kb-doctor', version: '0' } } }),
          signal: AbortSignal.timeout(8000),
        });
        line(r.status === 200, `token${p ? ` + project "${p}"` : ''}: ${r.status === 200 ? 'hợp lệ' : r.status === 401 ? 'token sai hoặc đã bị thu hồi (401)' : r.status === 403 ? 'token KHÔNG có quyền với project này (403)' : `HTTP ${r.status}`}`);
      } catch (e) {
        line(false, `kiểm tra token thất bại (${e.cause?.code ?? e.message})`);
      }
    }
    for (const f of cfg.folders) {
      console.log(`\n${f.dir}`);
      line(fs.existsSync(f.dir), 'thư mục tồn tại');
      if (!fs.existsSync(f.dir)) continue;
      for (const a of f.agents) {
        line(hasBin(a), `${a}: có trên PATH`);
        for (const r of verifyInstall(a, ctxOf(cfg, f))) line(r.ok, `${a}: ${r.msg}`);
      }
    }
    console.log(bad ? `\n${bad} vấn đề. Thử: node worker-kit/kb.mjs sync` : '\nTất cả ổn.');
    process.exit(bad ? 1 : 0);
    break;
  }

  case 'sync': {
    const cfg = requireConfig();
    await loadProfile(cfg);
    let failed = 0;
    for (const f of cfg.folders) {
      if (!fs.existsSync(f.dir)) {
        console.error(`\n✗ ${f.dir} không còn tồn tại (kb remove để xoá khỏi danh sách)`);
        failed++;
        continue;
      }
      const ok = applyFolder(cfg, f, f.agents);
      failed += f.agents.length - ok.length;
    }
    if (!flag('dry-run')) saveConfig(cfg);
    console.log(flag('dry-run') ? '\nDry run: chưa ghi gì.' : failed ? `\n${failed} mục lỗi.` : `\nĐã áp dụng lại cho ${cfg.folders.length} thư mục.`);
    process.exit(failed ? 1 : 0);
    break;
  }

  case 'remove': {
    const cfg = loadConfig();
    const d = positional();
    if (!d) die('remove cần thư mục: kb remove <thư mục> [--agent a]');
    const dir = canonical(d.replace(/^~(?=$|\/)/, process.env.HOME ?? ''));
    const f = findFolder(cfg, dir);
    if (!f) die(`${dir} chưa được đăng ký (xem: kb list)`, 1);
    const drop = opt('agent') ? agentsFrom(opt('agent')) : [...f.agents];
    const keep = f.agents.filter((a) => !drop.includes(a));
    const out = io();
    if (!fs.existsSync(dir)) console.log('Thư mục không còn tồn tại; chỉ xoá khỏi danh sách.');
    else {
      for (const a of drop.filter((x) => f.agents.includes(x))) {
        console.log(`\n[${a}] gỡ khỏi ${dir}`);
        try {
          const { notes } = UNINSTALLERS[a](out, { ...ctxOf(cfg, f), keep });
          for (const n of notes) console.log(`  → ${n}`);
        } catch (e) {
          console.error(`  FAILED: ${e instanceof Error ? e.message : e}`);
        }
      }
      setGitExcludes(out, dir, keep.flatMap((a) => excludeEntries(a, f)));
    }
    if (!flag('dry-run')) {
      if (keep.length) upsertFolder(cfg, { ...f, agents: keep });
      else dropFolder(cfg, f.dir);
      saveConfig(cfg);
    }
    console.log(flag('dry-run') ? '\nDry run: chưa ghi gì.' : `\nĐã gỡ. ${keep.length ? `Còn lại trong thư mục này: ${keep.join(', ')}.` : 'Thư mục không còn dùng orchestrator.'}`);
    break;
  }

  case undefined:
  case 'help':
  case '--help':
    usage();
    break;

  default:
    console.error(`lệnh không hợp lệ: ${cmd}`);
    usage();
    process.exit(2);
}
