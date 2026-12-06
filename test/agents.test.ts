import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-ignore plain ESM without types
import { PROBE_SYSTEM, mcpUrl, probeCommand, renderSkill, rulesBlock, scopeText, upsertBlock } from '../worker-kit/lib/agents.mjs';
import { MockRunner, listen, synthReply, testApp, until } from './helpers';

const URL_ = 'http://127.0.0.1:8787/mcp';
const TOKEN = 'koa_testtoken_0123456789';
const U = ['--scope', 'user'];

interface Sandbox {
  home: string;
  proj: string;
  codexHome: string;
  bin: string;
  log: string;
  logLines(): string[];
  install(args: string[], o?: { fakes?: string[]; env?: Record<string, string>; lean?: boolean }): { status: number | null; out: string };
  cleanup(): void;
}

function sandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agents-'));
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codexhome');
  const bin = path.join(root, 'bin');
  const proj = path.join(root, 'proj');
  const log = path.join(root, 'calls.log');
  for (const d of [home, codexHome, bin, proj]) fs.mkdirSync(d, { recursive: true });
  const fake = (name: string) => {
    const f = path.join(bin, name);
    fs.writeFileSync(f, `#!/bin/sh\necho "${name} $*" >> "$FAKE_LOG"\ncase "$1" in --version) echo "fake 1.0"; exit 0;; esac\nexit 0\n`);
    fs.chmodSync(f, 0o755);
  };
  // fakes live in separate dirs so a test can choose which agents are "installed"
  const fakeDirs: Record<string, string> = {};
  for (const n of ['claude', 'codex', 'agy']) {
    const d = path.join(root, `fake-${n}`);
    fs.mkdirSync(d);
    fakeDirs[n] = d;
    const f = path.join(d, n);
    fs.writeFileSync(f, `#!/bin/sh\necho "CWD $(pwd -P)" >> "$FAKE_LOG"\necho "${n} $*" >> "$FAKE_LOG"\ncase "$1" in --version) echo "fake 1.0"; exit 0;; esac\nexit 0\n`);
    fs.chmodSync(f, 0o755);
  }
  void fake;
  return {
    home, proj, codexHome, bin, log,
    logLines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    install(args, o = {}) {
      const PATH = [...(o.fakes ?? []).map((n) => fakeDirs[n]), '/usr/bin', '/bin'].join(':');
      // most tests exercise the skill/rules files, so they opt in; `lean: true` runs the real default (MCP + permissions only)
      const withRules = o.lean ? [] : ['--with-rules'];
      const r = spawnSync(process.execPath, ['worker-kit/install.mjs', ...args, ...withRules], {
        env: { PATH, HOME: home, CODEX_HOME: codexHome, FAKE_LOG: log, ...o.env },
        encoding: 'utf8',
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const read = (f: string) => fs.readFileSync(f, 'utf8');
const countOf = (text: string, needle: string) => text.split(needle).length - 1;
const allFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]));

/** Parse TOML with python's tomllib when available; null when it is not (the test then skips that assertion). */
function toml(file: string): any | null {
  const r = spawnSync('python3', ['-c', 'import tomllib,json,sys; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', file], { encoding: 'utf8' });
  return r.status === 0 ? JSON.parse(r.stdout) : null;
}

describe('rules block helper', () => {
  it('upsertBlock appends once and replaces in place', () => {
    const b1 = rulesBlock({ centralize: false });
    const once = upsertBlock('# mine\n', b1);
    assert.equal(countOf(once, 'koa-worker-kit:begin'), 1);
    const twice = upsertBlock(once, rulesBlock({ centralize: true }));
    assert.equal(countOf(twice, 'koa-worker-kit:begin'), 1);
    assert.match(twice, /không tự web-search/);
    assert.ok(twice.startsWith('# mine'));
  });
});

describe('install: claude', () => {
  it('writes skill, rules and permissions, keeps existing settings, is idempotent', () => {
    const s = sandbox();
    try {
      const dir = path.join(s.home, '.claude');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } }));
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# my rules\n');
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'claude', '--url', URL_, '--token', TOKEN, '--block-web'], { fakes: ['claude'] }).status, 0);
      const set = JSON.parse(read(path.join(dir, 'settings.json')));
      assert.equal(set.theme, 'dark');
      assert.ok(set.permissions.allow.includes('Bash(ls)') && set.permissions.allow.includes('mcp__koa__await_answer'));
      assert.deepEqual(set.permissions.deny, ['WebSearch', 'WebFetch']);
      assert.equal(countOf(read(path.join(dir, 'CLAUDE.md')), 'koa-worker-kit:begin'), 1);
      assert.ok(fs.existsSync(path.join(dir, 'skills/koa-research/SKILL.md')));
      const adds = s.logLines().filter((l) => l.startsWith('claude mcp add'));
      assert.equal(adds.length, 2);
      assert.match(adds[0], /--transport http --scope user koa http:\/\/127\.0\.0\.1:8787\/mcp --header Authorization: Bearer koa_testtoken/);
    } finally {
      s.cleanup();
    }
  });
  it('is the default agent', () => {
    const s = sandbox();
    try {
      assert.equal(s.install([...U, '--url', URL_, '--token', TOKEN, '--no-mcp']).status, 0);
      assert.ok(fs.existsSync(path.join(s.home, '.claude/skills/koa-research/SKILL.md')));
    } finally {
      s.cleanup();
    }
  });
});

describe('install: codex', () => {
  it('default: registers via `codex mcp add` with an env var, keeps the token out of every file', () => {
    const s = sandbox();
    try {
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'codex', '--url', URL_, '--token', TOKEN], { fakes: ['codex'] }).status, 0);
      const adds = s.logLines().filter((l) => l.startsWith('codex mcp add'));
      assert.equal(adds[0], `codex mcp add koa --url ${URL_} --bearer-token-env-var KOA_TOKEN`);
      assert.ok(s.logLines().some((l) => l === 'codex mcp remove koa'), 'replaces an older registration');
      const agentsMd = path.join(s.codexHome, 'AGENTS.md');
      assert.equal(countOf(read(agentsMd), 'koa-worker-kit:begin'), 1);
      assert.ok(fs.existsSync(path.join(s.home, '.agents/skills/koa-research/SKILL.md')));
      for (const f of [...allFiles(s.home), ...allFiles(s.codexHome)]) assert.ok(!read(f).includes(TOKEN), `token must not be written to ${f}`);
    } finally {
      s.cleanup();
    }
  });

  it('works without a token in env-var mode (codex only)', () => {
    const s = sandbox();
    try {
      const r = s.install([...U, '--agent', 'codex', '--url', URL_], { fakes: ['codex'] });
      assert.equal(r.status, 0);
      assert.match(r.out, /export KOA_TOKEN=/);
    } finally {
      s.cleanup();
    }
  });

  it('--token-in-config: valid TOML, chmod 600, one block after re-runs, refuses to clobber a foreign [mcp_servers.koa]', () => {
    const s = sandbox();
    try {
      fs.writeFileSync(path.join(s.codexHome, 'config.toml'), 'model = "gpt-x"\n\n[tools]\nfoo = 1\n');
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'codex', '--token-in-config', '--url', URL_, '--token', TOKEN]).status, 0, 'works even without codex on PATH');
      const cfg = path.join(s.codexHome, 'config.toml');
      assert.equal(countOf(read(cfg), 'koa-worker-kit:begin'), 1);
      assert.equal(fs.statSync(cfg).mode & 0o777, 0o600);
      const parsed = toml(cfg);
      if (parsed) {
        assert.equal(parsed.model, 'gpt-x');
        assert.equal(parsed.tools.foo, 1);
        assert.deepEqual(parsed.mcp_servers.koa, { url: URL_, http_headers: { Authorization: `Bearer ${TOKEN}` } });
      }

      const s2 = sandbox();
      try {
        fs.writeFileSync(path.join(s2.codexHome, 'config.toml'), '[mcp_servers.koa]\nurl = "http://elsewhere/mcp"\n');
        const before = read(path.join(s2.codexHome, 'config.toml'));
        const r = s2.install([...U, '--agent', 'codex', '--token-in-config', '--url', URL_, '--token', TOKEN]);
        assert.equal(r.status, 1);
        assert.match(r.out, /already defines \[mcp_servers\.koa\]/);
        assert.equal(read(path.join(s2.codexHome, 'config.toml')), before, 'file untouched on conflict');
      } finally {
        s2.cleanup();
      }
    } finally {
      s.cleanup();
    }
  });

  it('--block-web sets a top-level web_search (before any table) and never overrides the user’s own', () => {
    const s = sandbox();
    try {
      fs.writeFileSync(path.join(s.codexHome, 'config.toml'), '[tools]\nfoo = 1\n');
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'codex', '--block-web', '--url', URL_], { fakes: ['codex'] }).status, 0);
      const cfg = path.join(s.codexHome, 'config.toml');
      assert.equal(countOf(read(cfg), 'web_search'), 1);
      const parsed = toml(cfg);
      if (parsed) {
        assert.equal(parsed.web_search, 'disabled');
        assert.equal(parsed.tools.foo, 1, 'still a top-level key, not swallowed by [tools]');
      }

      const s2 = sandbox();
      try {
        fs.writeFileSync(path.join(s2.codexHome, 'config.toml'), 'web_search = "live"\n');
        const r = s2.install([...U, '--agent', 'codex', '--block-web', '--url', URL_], { fakes: ['codex'] });
        assert.match(r.out, /web_search/);
        assert.equal(read(path.join(s2.codexHome, 'config.toml')), 'web_search = "live"\n');
      } finally {
        s2.cleanup();
      }
    } finally {
      s.cleanup();
    }
  });

  it('writes the rules into AGENTS.override.md when that file exists (Codex reads only one)', () => {
    const s = sandbox();
    try {
      fs.writeFileSync(path.join(s.codexHome, 'AGENTS.override.md'), '# override\n');
      const r = s.install([...U, '--agent', 'codex', '--url', URL_, '--no-mcp']);
      assert.equal(r.status, 0);
      assert.match(read(path.join(s.codexHome, 'AGENTS.override.md')), /koa-worker-kit:begin/);
      assert.ok(!fs.existsSync(path.join(s.codexHome, 'AGENTS.md')));
    } finally {
      s.cleanup();
    }
  });
});

describe('install: agy', () => {
  it('uses `agy mcp add` (flags before the name), allows mcp(koa/*), keeps existing settings, token file is 600', () => {
    const s = sandbox();
    try {
      const sf = path.join(s.home, '.gemini/antigravity-cli/settings.json');
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, JSON.stringify({ colorScheme: 'light', permissions: { allow: ['command(git)'] } }));
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'agy', '--url', URL_, '--token', TOKEN], { fakes: ['agy'] }).status, 0);
      const add = s.logLines().find((l) => l.startsWith('agy mcp add'))!;
      assert.equal(add, `agy mcp add --header Authorization: Bearer ${TOKEN} koa ${URL_}`);
      const set = JSON.parse(read(sf));
      assert.equal(set.colorScheme, 'light');
      assert.deepEqual(set.permissions.allow, ['command(git)', 'mcp(koa/*)']);
      assert.equal(countOf(read(path.join(s.home, '.gemini/AGENTS.md')), 'koa-worker-kit:begin'), 1);
      assert.ok(fs.existsSync(path.join(s.home, '.gemini/config/skills/koa-research/SKILL.md')));
    } finally {
      s.cleanup();
    }
  });

  it('without agy on PATH it edits mcp_config.json directly, preserving other servers, chmod 600', () => {
    const s = sandbox();
    try {
      const mf = path.join(s.home, '.gemini/config/mcp_config.json');
      fs.mkdirSync(path.dirname(mf), { recursive: true });
      fs.writeFileSync(mf, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
      for (let i = 0; i < 2; i++) assert.equal(s.install([...U, '--agent', 'agy', '--url', URL_, '--token', TOKEN]).status, 0);
      const cfg = JSON.parse(read(mf));
      assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ['koa', 'other']);
      assert.deepEqual(cfg.mcpServers.koa, { disabled: false, serverUrl: URL_, headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(fs.statSync(mf).mode & 0o777, 0o600);
    } finally {
      s.cleanup();
    }
  });

  it('refuses to modify an invalid settings.json', () => {
    const s = sandbox();
    try {
      const sf = path.join(s.home, '.gemini/antigravity-cli/settings.json');
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, '{ not json');
      const r = s.install([...U, '--agent', 'agy', '--url', URL_, '--token', TOKEN, '--no-mcp']);
      assert.equal(r.status, 1);
      assert.match(r.out, /not valid JSON/);
      assert.equal(read(sf), '{ not json');
    } finally {
      s.cleanup();
    }
  });
});

describe('install: selection', () => {
  it('auto installs exactly the agents found on PATH; a list installs several; one failure does not stop the others', () => {
    const s = sandbox();
    try {
      const r = s.install([...U, '--agent', 'auto', '--url', URL_, '--token', TOKEN, '--no-mcp'], { fakes: ['claude', 'codex'] });
      assert.equal(r.status, 0);
      assert.match(r.out, /detected: claude, codex/);
      assert.ok(fs.existsSync(path.join(s.home, '.claude/skills/koa-research/SKILL.md')));
      assert.ok(fs.existsSync(path.join(s.codexHome, 'AGENTS.md')));
      assert.ok(!fs.existsSync(path.join(s.home, '.gemini')));
    } finally {
      s.cleanup();
    }
    const s2 = sandbox();
    try {
      fs.mkdirSync(path.join(s2.home, '.gemini/antigravity-cli'), { recursive: true });
      fs.writeFileSync(path.join(s2.home, '.gemini/antigravity-cli/settings.json'), '{ broken');
      const r = s2.install([...U, '--agent', 'agy,claude', '--url', URL_, '--token', TOKEN, '--no-mcp']);
      assert.equal(r.status, 1);
      assert.match(r.out, /\[agy\] FAILED/);
      assert.ok(fs.existsSync(path.join(s2.home, '.claude/skills/koa-research/SKILL.md')), 'claude still installed');
    } finally {
      s2.cleanup();
    }
  });
  it('rejects unknown agents and missing arguments; --dry-run writes nothing', () => {
    const s = sandbox();
    try {
      assert.equal(s.install([...U, '--agent', 'vim', '--url', URL_, '--token', TOKEN]).status, 2);
      assert.equal(s.install([...U, '--agent', 'agy', '--url', URL_]).status, 2, 'agy needs a token');
      assert.equal(s.install([...U, '--agent', 'auto', '--url', URL_, '--token', TOKEN]).status, 2, 'nothing on PATH');
      const r = s.install([...U, '--agent', 'claude,codex,agy', '--url', URL_, '--token', TOKEN, '--dry-run'], { fakes: ['claude', 'codex', 'agy'] });
      assert.equal(r.status, 0);
      assert.match(r.out, /\[dry-run\]/);
      assert.deepEqual(fs.readdirSync(s.home), []);
      assert.deepEqual(fs.readdirSync(s.codexHome), []);
      assert.deepEqual(s.logLines().filter((l) => / mcp (add|remove)/.test(l)), [], 'dry run does not call the agent CLIs');
    } finally {
      s.cleanup();
    }
  });
  it('generic prints the URL, header and rules, and writes nothing', () => {
    const s = sandbox();
    try {
      const r = s.install([...U, '--agent', 'generic', '--url', URL_]);
      assert.equal(r.status, 0);
      assert.match(r.out, new RegExp(URL_.replace(/\./g, '\\.')));
      assert.match(r.out, /Authorization: Bearer/);
      assert.match(r.out, /koa-worker-kit:begin/);
      assert.deepEqual(fs.readdirSync(s.home), []);
    } finally {
      s.cleanup();
    }
  });
});

describe('probe command adapters', () => {
  const base = { question: 'Cổng nào?', maxTokens: 300, dirs: ['/notes', '/repo'] };
  it('claude: read-only tools, lean flags, prompt on stdin, usage from the CLI', () => {
    const c = probeCommand('claude', base);
    assert.equal(c.bin, 'claude');
    for (const f of ['--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--disable-slash-commands', '--add-dir', '/repo']) assert.ok(c.args.includes(f), f);
    assert.equal(c.cwd, '/notes');
    assert.match(c.stdin!, /<question>\nCổng nào\?/);
    assert.deepEqual(c.parse('{"is_error":false,"result":" 4100 ","usage":{"input_tokens":10,"cache_read_input_tokens":5,"output_tokens":3}}'), { text: '4100', tokens: 18 });
    assert.equal(c.parse('{"is_error":true}'), null);
    assert.equal(c.parse('garbage'), null);
  });
  it('codex: read-only sandbox, ephemeral, ignores user config, ONLY the first directory, prompt on stdin', () => {
    const c = probeCommand('codex', base);
    assert.equal(c.bin, 'codex');
    assert.deepEqual(c.args.slice(0, 9), ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '-C', '/notes']);
    assert.equal(c.args.at(-1), '-');
    assert.ok(!c.args.includes('--add-dir'), 'add-dir would grant write access');
    assert.ok(!c.args.includes('/repo'));
    assert.ok(c.stdin!.startsWith(PROBE_SYSTEM));
    assert.deepEqual(probeCommand('codex', { ...base, model: 'gpt-x' }).args.slice(-3), ['-m', 'gpt-x', '-']);
    const r = c.parse('  Cổng 4100.  ')!;
    assert.equal(r.text, 'Cổng 4100.');
    assert.ok(r.tokens > 0, 'estimated');
    assert.equal(c.parse('   '), null);
  });
  it('agy: -p with the prompt, JSON output, extra dirs via --add-dir, usage from the envelope', () => {
    const c = probeCommand('agy', base);
    assert.equal(c.bin, 'agy');
    assert.equal(c.args[0], '-p');
    assert.ok(c.args[1].includes(PROBE_SYSTEM));
    assert.deepEqual(c.args.slice(2, 5), ['--output-format', 'json', '--disable-slash-commands']);
    assert.deepEqual(c.args.slice(-2), ['--add-dir', '/repo']);
    assert.equal(c.stdin, null);
    assert.deepEqual(c.parse('{"status":"SUCCESS","response":"4100\\n","usage":{"total_tokens":42}}'), { text: '4100', tokens: 42 });
    assert.equal(c.parse('{"status":"ERROR"}'), null);
  });
  it('rejects an unknown agent', () => assert.throws(() => probeCommand('vim', base), /unknown agent/));
});

describe('probe-responder with codex and agy (fake binaries, real gateway)', () => {
  for (const agent of ['codex', 'agy'] as const) {
    it(`${agent}: answers a probe and records usage`, async () => {
      const runner = new MockRunner((req) => (req.purpose === 'synth-s3' ? synthReply({ l0: `Theo ghi chú: cổng 4100 (${agent}).`, citations: [{ ref: 'P1' }] }) : synthReply({ sufficient: false, l0: '' })));
      const env = await testApp({ runner });
      env.app.kb.settings.setMany({ s4_enabled: false, probe_wait_ms: 25000 });
      const srv = await listen(env.app);
      const dir = path.join(env.tmp, 'notes');
      fs.mkdirSync(dir);
      const state = path.join(env.tmp, 'state');
      const argsLog = path.join(env.tmp, 'args.log');
      const fakeBin = path.join(dir, `fake-${agent}.sh`);
      // codex prints plain text; agy prints its JSON envelope. Both log their argv so we can check the real command line.
      const reply = agent === 'codex' ? 'echo "Cổng của dịch vụ là 4100."' : `printf '{"status":"SUCCESS","response":"Cổng của dịch vụ là 4100.","usage":{"total_tokens":42}}'`;
      fs.writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argsLog}"\ncat > /dev/null 2>&1 < /dev/stdin || true\n${reply}\n`);
      fs.chmodSync(fakeBin, 0o755);
      let child: ChildProcess | null = null;
      try {
        child = spawn(process.execPath, ['worker-kit/probe-responder.mjs', '--agent', agent, '--url', srv.base, '--token', 'tok-bob', '--cwd', dir, '--bin', fakeBin, '--state-dir', state, '--wait-ms', '2000'], { stdio: 'ignore' });
        await until(() => env.app.kb.lastPoll.has('bob'), 20000);
        const r = await env.app.service.ask({ question: 'Dịch vụ thanh toán nghe ở cổng nào' }, { name: 'alice', projects: ['alpha'] });
        assert.equal(r.tier, 'S3');
        assert.match(runner.calls.find((c) => c.purpose === 'synth-s3')!.prompt, /cổng của dịch vụ là 4100/i);
        const usage = JSON.parse(read(path.join(state, fs.readdirSync(state).find((f) => f.startsWith('usage-'))!)));
        if (agent === 'agy') assert.equal(usage.tokens, 42);
        else assert.ok(usage.tokens > 0);
        const argv = read(argsLog);
        if (agent === 'codex') assert.match(argv, /exec --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules -s read-only -C .*notes -/);
        else assert.match(argv, /^-p [\s\S]*--output-format json --disable-slash-commands/);
      } finally {
        child?.kill();
        await srv.close();
        env.cleanup();
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------
// Project scope: only prompts inside ONE project may use the kb

const gitInit = (dir: string) => spawnSync('git', ['init', '-q'], { cwd: dir });
const git = (dir: string, ...a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).stdout;
const excludeOf = (dir: string) => read(path.join(dir, '.git/info/exclude'));
const TOPIC = 'Dự án Billing: API thanh toán & quy ước';

describe('scope text, skill template and project-bound URL', () => {
  it('scopeText prefers --topic, then the KB project, then a generic team scope', () => {
    assert.equal(scopeText({ topic: '  a\n b ', kbProject: 'x' }), 'a b');
    assert.match(scopeText({ kbProject: 'billing' }), /dự án "billing"/);
    assert.match(scopeText({}), /tri thức nội bộ của team/);
  });
  it('renderSkill yields valid, quoted YAML even when the topic has quotes and colons', () => {
    const tpl = read(path.resolve('worker-kit/skills/koa-research/SKILL.md'));
    const out = renderSkill(tpl, { topic: 'Dự án "Billing": API: thanh toán' });
    const fm = /^---\ndescription: (.*)\n---|^---\nname: koa-research\ndescription: (.*)\n---/.exec(out)!;
    const desc = JSON.parse(fm[1] ?? fm[2]);
    assert.match(desc, /Dự án "Billing": API: thanh toán/);
    assert.match(desc, /KHÔNG dùng cho câu hỏi chung/);
    assert.ok(!out.includes('{{'), 'no unreplaced placeholders');
    assert.match(out, /\*\*Kho này chỉ chứa tri thức của MỘT dự án: Dự án "Billing": API: thanh toán\.\*\*/);
  });
  it('mcpUrl binds the project and keeps existing query parameters', () => {
    assert.equal(mcpUrl({ url: URL_ }), URL_);
    assert.equal(mcpUrl({ url: URL_, kbProject: 'billing' }), `${URL_}?project=billing`);
    assert.equal(mcpUrl({ url: `${URL_}?x=1`, kbProject: 'a b' }), `${URL_}?x=1&project=a+b`);
  });
});

describe('install: project scope', () => {
  it('requires an explicit, existing --dir and a valid --scope', () => {
    const s = sandbox();
    try {
      const noDir = s.install(['--agent', 'claude', '--url', URL_, '--token', TOKEN], { fakes: ['claude'] });
      assert.equal(noDir.status, 2);
      assert.match(noDir.out, /--dir/);
      assert.equal(s.install(['--agent', 'claude', '--dir', path.join(s.home, 'nope'), '--url', URL_, '--token', TOKEN]).status, 2);
      assert.equal(s.install(['--scope', 'bogus', '--agent', 'claude', '--url', URL_, '--token', TOKEN]).status, 2);
      assert.deepEqual(fs.readdirSync(s.proj), []);
    } finally {
      s.cleanup();
    }
  });

  it('claude: writes only inside the project, MCP is local-scope and bound to the KB project, personal files stay out of git', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const args = ['--agent', 'claude', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN];
      for (let i = 0; i < 2; i++) assert.equal(s.install(args, { fakes: ['claude'] }).status, 0);

      assert.deepEqual(fs.readdirSync(s.home), [], 'nothing is written to the user’s home');
      assert.deepEqual(fs.readdirSync(s.codexHome), []);
      const skill = read(path.join(s.proj, '.claude/skills/koa-research/SKILL.md'));
      assert.match(skill, /Dự án Billing: API thanh toán & quy ước/);
      assert.match(skill, /KHÔNG dùng cho câu hỏi chung/);
      const rules = read(path.join(s.proj, 'CLAUDE.local.md'));
      assert.equal(countOf(rules, 'koa-worker-kit:begin'), 1);
      assert.match(rules, /Phạm vi: Dự án Billing/);
      assert.match(rules, /Câu hỏi chung[^\n]*KHÔNG dùng koa/);
      assert.ok(!fs.existsSync(path.join(s.proj, 'CLAUDE.md')));
      const set = JSON.parse(read(path.join(s.proj, '.claude/settings.local.json')));
      assert.ok(set.permissions.allow.includes('mcp__koa__ask'));
      assert.equal(set.permissions.deny, undefined);

      const lines = s.logLines();
      const i = lines.findIndex((l) => l.startsWith('claude mcp add'));
      assert.equal(lines[i], `claude mcp add --transport http --scope local koa ${URL_}?project=billing --header Authorization: Bearer ${TOKEN}`);
      assert.equal(lines[i - 1], `CWD ${fs.realpathSync(s.proj)}`, 'registered from inside the project, so it is scoped to it');
      assert.ok(lines.some((l) => l === 'claude mcp remove --scope local koa'));

      const ex = excludeOf(s.proj);
      assert.equal(countOf(ex, 'koa-worker-kit:begin'), 1, 'one exclude block after two runs');
      for (const f of ['.claude/settings.local.json', 'CLAUDE.local.md', '.claude/skills/koa-research/']) assert.ok(ex.includes(f), f);
      assert.equal(git(s.proj, 'status', '--porcelain').trim(), '', 'git sees none of the kit’s files');
    } finally {
      s.cleanup();
    }
  });

  it('claude --share writes normal project files for the team; --no-rules skips rules; --block-web warns about its breadth', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const r = s.install(['--agent', 'claude', '--dir', s.proj, '--share', '--block-web', '--url', URL_, '--token', TOKEN], { fakes: ['claude'] });
      assert.equal(r.status, 0);
      assert.match(read(path.join(s.proj, 'CLAUDE.md')), /koa-worker-kit:begin/);
      assert.ok(!fs.existsSync(path.join(s.proj, 'CLAUDE.local.md')));
      assert.deepEqual(JSON.parse(read(path.join(s.proj, '.claude/settings.local.json'))).permissions.deny, ['WebSearch', 'WebFetch']);
      assert.match(r.out, /MỌI prompt trong dự án/);
      const status = git(s.proj, 'status', '--porcelain');
      assert.match(status, /CLAUDE\.md/);
      assert.match(status, /\.claude\//, 'the shared skill is visible to git');
      assert.ok(!excludeOf(s.proj).includes('koa-research'));
    } finally {
      s.cleanup();
    }
    const s2 = sandbox();
    try {
      assert.equal(s2.install(['--agent', 'claude', '--dir', s2.proj, '--no-mcp', '--url', URL_, '--token', TOKEN], { lean: true }).status, 0);
      assert.ok(!fs.existsSync(path.join(s2.proj, 'CLAUDE.local.md')) && !fs.existsSync(path.join(s2.proj, 'CLAUDE.md')));
      assert.ok(!fs.existsSync(path.join(s2.proj, '.claude/skills')), 'lean: no skill either');
    } finally {
      s2.cleanup();
    }
  });

  it('codex: project .codex/config.toml with the token in an env var, trust instructions, nothing global, no codex CLI call', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const r = s.install(['--agent', 'codex', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN], { fakes: ['codex'] });
      assert.equal(r.status, 0);
      const cfg = path.join(s.proj, '.codex/config.toml');
      const parsed = toml(cfg);
      if (parsed) assert.deepEqual(parsed.mcp_servers.koa, { url: `${URL_}?project=billing`, bearer_token_env_var: 'KOA_TOKEN' });
      assert.match(read(path.join(s.proj, 'AGENTS.md')), /Phạm vi: Dự án Billing/);
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/skills/koa-research/SKILL.md')));
      assert.deepEqual(fs.readdirSync(s.home), []);
      assert.deepEqual(fs.readdirSync(s.codexHome), []);
      assert.ok(!s.logLines().some((l) => l.startsWith('codex mcp')), 'project scope never uses the global `codex mcp add`');
      const real = fs.realpathSync(s.proj);
      assert.ok(r.out.includes(`[projects.${JSON.stringify(real)}]`), 'trust snippet uses the REAL path');
      assert.match(r.out, /trust_level = "trusted"/);
      assert.match(r.out, /export KOA_TOKEN=/);
      for (const f of allFiles(s.proj).filter((f) => !f.includes('/.git/'))) assert.ok(!read(f).includes(TOKEN), `token must not be written to ${f}`);
      const ex = excludeOf(s.proj);
      assert.ok(ex.includes('.codex/config.toml'));
      assert.ok(!ex.includes('AGENTS.md'), 'AGENTS.md is a shared project file');
    } finally {
      s.cleanup();
    }
  });

  it('codex --token-in-config in a project: literal header, chmod 600, needs the token', () => {
    const s = sandbox();
    try {
      assert.equal(s.install(['--agent', 'codex', '--dir', s.proj, '--token-in-config', '--url', URL_]).status, 2, 'token required');
      assert.equal(s.install(['--agent', 'codex', '--dir', s.proj, '--token-in-config', '--url', URL_, '--token', TOKEN]).status, 0);
      const cfg = path.join(s.proj, '.codex/config.toml');
      assert.equal(fs.statSync(cfg).mode & 0o777, 0o600);
      const parsed = toml(cfg);
      if (parsed) assert.equal(parsed.mcp_servers.koa.http_headers.Authorization, `Bearer ${TOKEN}`);
    } finally {
      s.cleanup();
    }
  });

  it('agy: workspace mcp_config.json (chmod 600, git-excluded), skill and AGENTS.md in the project; only the permission rule is global', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const r = s.install(['--agent', 'agy', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN], { fakes: ['agy'] });
      assert.equal(r.status, 0);
      const mf = path.join(s.proj, '.agents/mcp_config.json');
      assert.deepEqual(JSON.parse(read(mf)).mcpServers.koa, { disabled: false, serverUrl: `${URL_}?project=billing`, headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(fs.statSync(mf).mode & 0o777, 0o600);
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/skills/koa-research/SKILL.md')));
      assert.match(read(path.join(s.proj, 'AGENTS.md')), /Phạm vi: Dự án Billing/);
      assert.ok(!s.logLines().some((l) => l.startsWith('agy mcp add')), 'the global `agy mcp add` is not used');
      assert.deepEqual(fs.readdirSync(s.home), ['.gemini']);
      assert.deepEqual(allFiles(path.join(s.home, '.gemini')).map((f) => path.relative(s.home, f)), ['.gemini/antigravity-cli/settings.json']);
      assert.deepEqual(JSON.parse(read(path.join(s.home, '.gemini/antigravity-cli/settings.json'))).permissions.allow, ['mcp(koa/*)']);
      assert.ok(excludeOf(s.proj).includes('.agents/mcp_config.json'), 'the token file stays out of git');
      assert.ok(!git(s.proj, 'status', '--porcelain').includes('mcp_config'));
      // a second run creates mcp_config.json.bak (with the token): it must be excluded as well
      assert.equal(s.install(['--agent', 'agy', '--dir', s.proj, '--project', 'billing', '--url', URL_, '--token', TOKEN], { fakes: ['agy'] }).status, 0);
      assert.ok(fs.existsSync(`${mf}.bak`));
      assert.equal(git(s.proj, 'status', '--porcelain').replace(/.*AGENTS\.md\n?/, '').trim(), '', 'no token-bearing file is visible to git');
    } finally {
      s.cleanup();
    }
  });

  it('codex and agy in the same project share one AGENTS.md block and one skill; re-running changes nothing', () => {
    const s = sandbox();
    try {
      const args = ['--agent', 'codex,agy', '--dir', s.proj, '--project', 'billing', '--url', URL_, '--token', TOKEN];
      assert.equal(s.install(args, { fakes: ['codex', 'agy'] }).status, 0);
      const snapshot = Object.fromEntries(allFiles(s.proj).map((f) => [f, read(f)]));
      assert.equal(s.install(args, { fakes: ['codex', 'agy'] }).status, 0);
      for (const [f, content] of Object.entries(snapshot)) assert.equal(read(f), content, `${f} unchanged on re-run`);
      assert.equal(countOf(read(path.join(s.proj, 'AGENTS.md')), 'koa-worker-kit:begin'), 1);
    } finally {
      s.cleanup();
    }
  });

  it('installing several agents into one project accumulates the git excludes instead of overwriting them', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const common = ['--dir', s.proj, '--project', 'billing', '--url', URL_, '--token', TOKEN];
      for (const a of ['claude', 'codex', 'agy']) assert.equal(s.install(['--agent', a, ...common], { fakes: ['claude', 'codex', 'agy'] }).status, 0);
      assert.equal(s.install(['--agent', 'claude', ...common], { fakes: ['claude'] }).status, 0, 're-run');
      const ex = excludeOf(s.proj);
      assert.equal(countOf(ex, 'koa-worker-kit:begin'), 1);
      for (const f of ['CLAUDE.local.md', '.claude/settings.local.json', '.codex/config.toml', '.agents/mcp_config.json', '.agents/mcp_config.json.bak', '.agents/skills/koa-research/']) assert.ok(ex.includes(f), `${f} must stay excluded`);
      assert.equal(git(s.proj, 'status', '--porcelain').trim(), '?? AGENTS.md', 'only the shared AGENTS.md is visible to git');
    } finally {
      s.cleanup();
    }
  });

  it('--dry-run writes nothing into the project or git', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const before = excludeOf(s.proj);
      const r = s.install(['--agent', 'claude,codex,agy', '--dir', s.proj, '--project', 'billing', '--url', URL_, '--token', TOKEN, '--dry-run'], { fakes: ['claude', 'codex', 'agy'] });
      assert.equal(r.status, 0);
      assert.match(r.out, /\[dry-run\]/);
      assert.deepEqual(fs.readdirSync(s.proj).filter((f) => f !== '.git'), []);
      assert.equal(excludeOf(s.proj), before);
      assert.deepEqual(fs.readdirSync(s.home), []);
    } finally {
      s.cleanup();
    }
  });

  it('a non-git project directory works too (no exclude file is attempted)', () => {
    const s = sandbox();
    try {
      const r = s.install(['--agent', 'agy', '--dir', s.proj, '--url', URL_, '--token', TOKEN]);
      assert.equal(r.status, 0, r.out);
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/mcp_config.json')));
      assert.ok(!fs.existsSync(path.join(s.proj, '.git')));
    } finally {
      s.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Lean default: only the MCP connection and its permissions. The profile reaches the agent through the MCP server's own
// instructions and the folder it runs in already says which project it is in (measured with Claude Code).

describe('backups', () => {
  it('keeps the file as it was before the kit first touched it, and does not copy the kit’s own output over it', () => {
    const s = sandbox();
    try {
      const f = path.join(s.proj, '.claude/settings.local.json');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const original = JSON.stringify({ model: 'haiku', permissions: { allow: ['Bash(ls)'] } });
      fs.writeFileSync(f, original);
      const args = ['--agent', 'claude', '--dir', s.proj, '--url', URL_, '--token', TOKEN];
      for (let i = 0; i < 3; i++) assert.equal(s.install(args, { fakes: ['claude'], lean: true }).status, 0);
      assert.equal(read(`${f}.bak`), original, 'the original survives repeated runs');
      assert.ok(JSON.parse(read(f)).permissions.allow.includes('mcp__koa__ask'));
    } finally {
      s.cleanup();
    }
  });
});

describe('install: lean default (MCP + permissions only)', () => {
  const rel = (base: string, files: string[]) => files.map((f) => path.relative(base, f)).filter((f) => !f.startsWith('.git/')).sort();

  it('project scope writes only the connection files and nothing the team could see or commit', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      const r = s.install(['--agent', 'claude,codex,agy', '--dir', s.proj, '--project', 'billing', '--url', URL_, '--token', TOKEN], { fakes: ['claude', 'codex', 'agy'], lean: true });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(rel(s.proj, allFiles(s.proj)), ['.agents/mcp_config.json', '.agents/rules/koa.md', '.claude/settings.local.json', '.codex/config.toml']);
      assert.match(read(path.join(s.proj, '.agents/rules/koa.md')), /^---\ntrigger: always_on\n---\n/);
      assert.ok(!fs.existsSync(path.join(s.proj, 'AGENTS.md')), 'the team’s AGENTS.md is not touched');
      assert.equal(git(s.proj, 'status', '--porcelain').trim(), '', 'git sees nothing at all');
      const ex = excludeOf(s.proj);
      for (const f of ['.claude/settings.local.json', '.codex/config.toml', '.agents/mcp_config.json', '.agents/rules/koa.md']) assert.ok(ex.includes(f), f);
      assert.ok(!ex.includes('koa-research') && !ex.includes('CLAUDE.local.md'), 'no entries for files that are not written');
      // the connection itself is complete
      const lines = s.logLines();
      assert.ok(lines.some((l) => l.startsWith('claude mcp add') && l.includes('?project=billing')));
      assert.ok(JSON.parse(read(path.join(s.proj, '.claude/settings.local.json'))).permissions.allow.includes('mcp__koa__ask'));
      assert.match(read(path.join(s.proj, '.codex/config.toml')), /\[mcp_servers\.koa\]/);
      assert.match(read(path.join(s.proj, '.agents/mcp_config.json')), /serverUrl/);
      assert.deepEqual(rel(s.home, allFiles(s.home)), ['.gemini/antigravity-cli/settings.json'], 'only the agy permission rule is global');
    } finally {
      s.cleanup();
    }
  });

  it('user scope: no skill, no CLAUDE.md / AGENTS.md, only permissions and the MCP registration', () => {
    const s = sandbox();
    try {
      const r = s.install([...U, '--agent', 'claude,codex,agy', '--url', URL_, '--token', TOKEN], { fakes: ['claude', 'codex', 'agy'], lean: true });
      assert.equal(r.status, 0, r.out);
      const files = rel(s.home, allFiles(s.home));
      assert.deepEqual(files, ['.claude/settings.json', '.gemini/antigravity-cli/settings.json', '.gemini/config/rules/koa.md']);
      assert.deepEqual(fs.readdirSync(s.codexHome), [], 'nothing in CODEX_HOME');
      assert.ok(s.logLines().some((l) => l.startsWith('codex mcp add')) && s.logLines().some((l) => l.startsWith('agy mcp add')));
    } finally {
      s.cleanup();
    }
  });

  it('switching modes: --with-rules adds the skill and rules, lean removes them again and leaves the user’s own content', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      fs.writeFileSync(path.join(s.proj, 'AGENTS.md'), '# Team rules\n\n- be nice\n');
      fs.writeFileSync(path.join(s.proj, 'CLAUDE.local.md'), '# my notes\n');
      const args = ['--agent', 'claude,codex,agy', '--dir', s.proj, '--url', URL_, '--token', TOKEN];
      const fakes = ['claude', 'codex', 'agy'];
      assert.equal(s.install(args, { fakes }).status, 0);
      assert.match(read(path.join(s.proj, 'AGENTS.md')), /koa-worker-kit:begin/);
      assert.match(read(path.join(s.proj, 'CLAUDE.local.md')), /# my notes[\s\S]*koa-worker-kit:begin/);
      assert.ok(fs.existsSync(path.join(s.proj, '.claude/skills/koa-research/SKILL.md')) && fs.existsSync(path.join(s.proj, '.agents/skills/koa-research/SKILL.md')));

      assert.equal(s.install(args, { fakes, lean: true }).status, 0);
      assert.equal(read(path.join(s.proj, 'AGENTS.md')), '# Team rules\n\n- be nice\n', 'only the block was removed');
      assert.equal(read(path.join(s.proj, 'CLAUDE.local.md')), '# my notes\n');
      assert.ok(!fs.existsSync(path.join(s.proj, '.claude/skills')) && !fs.existsSync(path.join(s.proj, '.agents/skills')), 'skills removed');
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/mcp_config.json')) && fs.existsSync(path.join(s.proj, '.codex/config.toml')), 'the connection stays');
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/rules/koa.md')), 'agy keeps its personal rule file in lean mode');

      const snapshot = Object.fromEntries(allFiles(s.proj).filter((f) => !f.includes('/.git/')).map((f) => [f, read(f)]));
      assert.equal(s.install(args, { fakes, lean: true }).status, 0);
      for (const [f, c] of Object.entries(snapshot)) assert.equal(read(f), c, `${f} unchanged by a second lean run`);

      assert.equal(s.install(args, { fakes }).status, 0, 'and back again');
      assert.match(read(path.join(s.proj, 'AGENTS.md')), /Team rules[\s\S]*koa-worker-kit:begin/);
    } finally {
      s.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Legacy `kb` -> `koa` migration: a folder installed with the old kit is cleaned up on install/sync,
// without touching the user's own rules, settings or TOML.

describe('legacy kb -> koa migration', () => {
  it('upsertBlock strips a legacy kb block and leaves a single koa block', () => {
    const out = upsertBlock('# mine\n\n<!-- kb-worker-kit:begin -->\nold legacy rules\n<!-- kb-worker-kit:end -->\n', rulesBlock({ centralize: false }));
    assert.ok(out.startsWith('# mine'));
    assert.doesNotMatch(out, /kb-worker-kit/);
    assert.equal(countOf(out, 'koa-worker-kit:begin'), 1);
  });

  it('claude (project): legacy skill, MD block, permissions and git exclude are cleaned on install', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      fs.mkdirSync(path.join(s.proj, '.claude/skills/kb-research'), { recursive: true });
      fs.writeFileSync(path.join(s.proj, '.claude/skills/kb-research/SKILL.md'), 'legacy skill');
      fs.writeFileSync(path.join(s.proj, 'CLAUDE.local.md'), '# my notes\n\n<!-- kb-worker-kit:begin -->\n## Kho tri thức (MCP "kb")\nlegacy rules\n<!-- kb-worker-kit:end -->\n');
      fs.mkdirSync(path.join(s.proj, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(s.proj, '.claude/settings.local.json'), JSON.stringify({ model: 'haiku', permissions: { allow: ['Bash(ls)', 'mcp__kb__ask', 'mcp__kb__expand'] } }));
      fs.writeFileSync(path.join(s.proj, '.git/info/exclude'), '# mine\n\n# kb-worker-kit:begin\n.claude/settings.local.json\n.claude/skills/kb-research/\nCLAUDE.local.md\n# kb-worker-kit:end\n');

      const r = s.install(['--agent', 'claude', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN], { fakes: ['claude'] });
      assert.equal(r.status, 0, r.out);
      assert.ok(!fs.existsSync(path.join(s.proj, '.claude/skills/kb-research')), 'legacy skill removed');
      assert.ok(fs.existsSync(path.join(s.proj, '.claude/skills/koa-research/SKILL.md')), 'koa skill written');

      const rules = read(path.join(s.proj, 'CLAUDE.local.md'));
      assert.match(rules, /# my notes/, "the user's own notes survive");
      assert.doesNotMatch(rules, /kb-worker-kit/);
      assert.equal(countOf(rules, 'koa-worker-kit:begin'), 1);

      const set = JSON.parse(read(path.join(s.proj, '.claude/settings.local.json')));
      assert.equal(set.model, 'haiku', "the user's own settings survive");
      assert.ok(set.permissions.allow.includes('Bash(ls)'));
      assert.ok(set.permissions.allow.includes('mcp__koa__ask'));
      assert.ok(!set.permissions.allow.some((x: string) => x.startsWith('mcp__kb__')), 'legacy permissions filtered out');

      const ex = excludeOf(s.proj);
      assert.match(ex, /# mine/, "the user's own exclude lines survive");
      assert.doesNotMatch(ex, /kb-worker-kit/);
      assert.doesNotMatch(ex, /kb-research/);
      assert.equal(countOf(ex, 'koa-worker-kit:begin'), 1);
      assert.ok(ex.includes('.claude/skills/koa-research/'));
      assert.ok(ex.includes('.claude/settings.local.json'), 'still-valid legacy entries are migrated, not dropped');

      assert.ok(s.logLines().some((l) => l === 'claude mcp remove --scope local kb'), 'legacy MCP registration removed');
      assert.ok(s.logLines().some((l) => l === 'claude mcp remove --scope local koa'));
    } finally {
      s.cleanup();
    }
  });

  it('codex (project): legacy TOML block, AGENTS block, skill and git exclude are cleaned on install', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      fs.mkdirSync(path.join(s.proj, '.codex'), { recursive: true });
      fs.writeFileSync(
        path.join(s.proj, '.codex/config.toml'),
        'model = "gpt-x"\n\n# kb-worker-kit:begin\n[mcp_servers.kb]\nurl = "http://old.example/mcp"\nbearer_token_env_var = "KB_TOKEN"\n# kb-worker-kit:end\n\n[tools]\nfoo = 1\n',
      );
      fs.writeFileSync(path.join(s.proj, 'AGENTS.md'), '# Team rules\n\n<!-- kb-worker-kit:begin -->\nlegacy rules\n<!-- kb-worker-kit:end -->\n');
      fs.mkdirSync(path.join(s.proj, '.agents/skills/kb-research'), { recursive: true });
      fs.writeFileSync(path.join(s.proj, '.agents/skills/kb-research/SKILL.md'), 'legacy skill');
      fs.writeFileSync(path.join(s.proj, '.git/info/exclude'), '# mine\n\n# kb-worker-kit:begin\n.codex/config.toml\n.agents/skills/kb-research/\n# kb-worker-kit:end\n');

      const r = s.install(['--agent', 'codex', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN], { fakes: ['codex'] });
      assert.equal(r.status, 0, r.out);

      const cfgText = read(path.join(s.proj, '.codex/config.toml'));
      assert.doesNotMatch(cfgText, /kb-worker-kit/);
      assert.doesNotMatch(cfgText, /mcp_servers\.kb/);
      const parsed = toml(path.join(s.proj, '.codex/config.toml'));
      if (parsed) {
        assert.equal(parsed.model, 'gpt-x', "the user's own TOML survives");
        assert.equal(parsed.tools.foo, 1);
        assert.deepEqual(parsed.mcp_servers.koa, { url: `${URL_}?project=billing`, bearer_token_env_var: 'KOA_TOKEN' });
        assert.equal(parsed.mcp_servers.kb, undefined);
      }

      const agents = read(path.join(s.proj, 'AGENTS.md'));
      assert.match(agents, /# Team rules/);
      assert.doesNotMatch(agents, /kb-worker-kit/);
      assert.equal(countOf(agents, 'koa-worker-kit:begin'), 1);

      assert.ok(!fs.existsSync(path.join(s.proj, '.agents/skills/kb-research')), 'legacy skill removed');
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/skills/koa-research/SKILL.md')));

      const ex = excludeOf(s.proj);
      assert.match(ex, /# mine/);
      assert.doesNotMatch(ex, /kb-worker-kit/);
      assert.doesNotMatch(ex, /kb-research/);
      assert.ok(ex.includes('.codex/config.toml'));
      assert.ok(ex.includes('.agents/skills/koa-research/'));
    } finally {
      s.cleanup();
    }
  });

  it('codex (user, --block-web): legacy web_search line is replaced and the legacy MCP registration is removed', () => {
    const s = sandbox();
    try {
      fs.writeFileSync(path.join(s.codexHome, 'config.toml'), 'web_search = "disabled" # kb-worker-kit\n\n[tools]\nfoo = 1\n');
      fs.writeFileSync(path.join(s.codexHome, 'AGENTS.md'), '# mine\n\n<!-- kb-worker-kit:begin -->\nlegacy rules\n<!-- kb-worker-kit:end -->\n');
      fs.mkdirSync(path.join(s.home, '.agents/skills/kb-research'), { recursive: true });
      fs.writeFileSync(path.join(s.home, '.agents/skills/kb-research/SKILL.md'), 'legacy skill');

      const r = s.install([...U, '--agent', 'codex', '--url', URL_, '--token', TOKEN, '--block-web'], { fakes: ['codex'] });
      assert.equal(r.status, 0, r.out);

      const cfgText = read(path.join(s.codexHome, 'config.toml'));
      assert.doesNotMatch(cfgText, /kb-worker-kit/);
      assert.equal(countOf(cfgText, 'web_search'), 1);
      assert.match(cfgText, /web_search = "disabled" # koa-worker-kit/);
      const parsed = toml(path.join(s.codexHome, 'config.toml'));
      if (parsed) {
        assert.equal(parsed.web_search, 'disabled');
        assert.equal(parsed.tools.foo, 1, "the user's own TOML survives");
      }

      const agents = read(path.join(s.codexHome, 'AGENTS.md'));
      assert.match(agents, /# mine/);
      assert.doesNotMatch(agents, /kb-worker-kit/);
      assert.equal(countOf(agents, 'koa-worker-kit:begin'), 1);
      assert.ok(!fs.existsSync(path.join(s.home, '.agents/skills/kb-research')), 'legacy skill removed');
      assert.ok(fs.existsSync(path.join(s.home, '.agents/skills/koa-research/SKILL.md')));

      assert.ok(s.logLines().some((l) => l === 'codex mcp remove kb'), 'legacy registration removed via the CLI');
      assert.ok(s.logLines().some((l) => l === 'codex mcp remove koa'));
      assert.ok(s.logLines().some((l) => l === `codex mcp add koa --url ${URL_} --bearer-token-env-var KOA_TOKEN`));
    } finally {
      s.cleanup();
    }
  });

  it('agy (project): legacy mcpServers.kb, mcp(kb/*), rules/kb.md and skill are cleaned, other servers/settings preserved', () => {
    const s = sandbox();
    try {
      gitInit(s.proj);
      fs.mkdirSync(path.join(s.proj, '.agents/rules'), { recursive: true });
      fs.mkdirSync(path.join(s.proj, '.agents/skills/kb-research'), { recursive: true });
      fs.writeFileSync(path.join(s.proj, '.agents/skills/kb-research/SKILL.md'), 'legacy skill');
      fs.writeFileSync(path.join(s.proj, '.agents/rules/kb.md'), 'legacy rule file');
      fs.writeFileSync(
        path.join(s.proj, '.agents/mcp_config.json'),
        JSON.stringify({ otherKey: 1, mcpServers: { kb: { disabled: false, serverUrl: 'http://old.example/mcp', headers: { Authorization: 'Bearer old' } }, other: { command: 'x' } } }),
      );
      fs.writeFileSync(path.join(s.proj, 'AGENTS.md'), '# Team rules\n\n<!-- kb-worker-kit:begin -->\nlegacy rules\n<!-- kb-worker-kit:end -->\n');
      const sf = path.join(s.home, '.gemini/antigravity-cli/settings.json');
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, JSON.stringify({ colorScheme: 'light', permissions: { allow: ['command(git)', 'mcp(kb/*)'] } }));

      const r = s.install(['--agent', 'agy', '--dir', s.proj, '--project', 'billing', '--topic', TOPIC, '--url', URL_, '--token', TOKEN], { fakes: ['agy'] });
      assert.equal(r.status, 0, r.out);

      const mf = JSON.parse(read(path.join(s.proj, '.agents/mcp_config.json')));
      assert.equal(mf.otherKey, 1, "the user's own settings survive");
      assert.deepEqual(mf.mcpServers.other, { command: 'x' }, 'other MCP servers preserved');
      assert.equal(mf.mcpServers.kb, undefined, 'legacy server removed');
      assert.deepEqual(mf.mcpServers.koa, { disabled: false, serverUrl: `${URL_}?project=billing`, headers: { Authorization: `Bearer ${TOKEN}` } });

      const set = JSON.parse(read(sf));
      assert.equal(set.colorScheme, 'light');
      assert.deepEqual(set.permissions.allow, ['command(git)', 'mcp(koa/*)'], 'legacy mcp(kb/*) replaced by mcp(koa/*)');

      assert.ok(!fs.existsSync(path.join(s.proj, '.agents/rules/kb.md')), 'legacy rule file removed');
      assert.ok(!fs.existsSync(path.join(s.proj, '.agents/skills/kb-research')), 'legacy skill removed');
      assert.ok(fs.existsSync(path.join(s.proj, '.agents/skills/koa-research/SKILL.md')));
      const agents = read(path.join(s.proj, 'AGENTS.md'));
      assert.match(agents, /# Team rules/);
      assert.doesNotMatch(agents, /kb-worker-kit/);
      assert.equal(countOf(agents, 'koa-worker-kit:begin'), 1);
    } finally {
      s.cleanup();
    }
  });

  it('agy (user): `agy mcp remove kb` is invoked and the legacy skill/permission are cleaned', () => {
    const s = sandbox();
    try {
      const sf = path.join(s.home, '.gemini/antigravity-cli/settings.json');
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, JSON.stringify({ permissions: { allow: ['mcp(kb/*)'] } }));
      fs.mkdirSync(path.join(s.home, '.gemini/config/skills/kb-research'), { recursive: true });
      fs.writeFileSync(path.join(s.home, '.gemini/config/skills/kb-research/SKILL.md'), 'legacy skill');
      fs.mkdirSync(path.join(s.home, '.gemini/config/rules'), { recursive: true });
      fs.writeFileSync(path.join(s.home, '.gemini/config/rules/kb.md'), 'legacy rule file');

      const r = s.install([...U, '--agent', 'agy', '--url', URL_, '--token', TOKEN], { fakes: ['agy'] });
      assert.equal(r.status, 0, r.out);
      assert.ok(s.logLines().some((l) => l === 'agy mcp remove kb'), 'legacy registration removed via the CLI');
      assert.deepEqual(JSON.parse(read(sf)).permissions.allow, ['mcp(koa/*)']);
      assert.ok(!fs.existsSync(path.join(s.home, '.gemini/config/skills/kb-research')), 'legacy skill removed');
      assert.ok(fs.existsSync(path.join(s.home, '.gemini/config/skills/koa-research/SKILL.md')));
      assert.ok(!fs.existsSync(path.join(s.home, '.gemini/config/rules/kb.md')), 'legacy rule file removed');
    } finally {
      s.cleanup();
    }
  });
});
