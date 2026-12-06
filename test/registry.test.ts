import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MockRunner, listen, synthReply, testApp, type TestEnv } from './helpers';

const URL_ = 'http://127.0.0.1:8787/mcp';
const TOKEN = 'koa_registry_token_0123456789';

interface Box {
  root: string;
  home: string;
  kbHome: string;
  proj: string;
  other: string;
  log: string;
  logLines(): string[];
  kb(args: string[], o?: { fakes?: string[]; env?: Record<string, string>; lean?: boolean }): Promise<{ status: number | null; out: string }>;
  cleanup(): void;
}

function box(): Box {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-reg-'));
  const home = path.join(root, 'home');
  const kbHome = path.join(root, 'kbhome');
  const proj = path.join(root, 'proj');
  const other = path.join(root, 'other');
  const log = path.join(root, 'calls.log');
  for (const d of [home, proj, other]) fs.mkdirSync(d, { recursive: true });
  const fakeDirs: Record<string, string> = {};
  for (const n of ['claude', 'codex', 'agy']) {
    const d = path.join(root, `fake-${n}`);
    fs.mkdirSync(d);
    fakeDirs[n] = d;
    fs.writeFileSync(path.join(d, n), `#!/bin/sh\necho "CWD $(pwd -P)" >> "$FAKE_LOG"\necho "${n} $*" >> "$FAKE_LOG"\ncase "$1" in --version) echo "fake 1.0"; exit 0;; esac\nexit 0\n`, { mode: 0o755 });
  }
  return {
    root, home, kbHome, proj, other, log,
    logLines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    kb(args, o = {}) {
      // `add` opts into the skill/rules files (the tests below check them); `lean: true` runs the real default
      if (args[0] === 'add' && !o.lean && !args.includes('--no-rules')) args = [...args, '--with-rules'];
      const PATH = [...(o.fakes ?? []).map((n) => fakeDirs[n]), '/usr/bin', '/bin'].join(':');
      return new Promise((resolve) => {
        const c = spawn(process.execPath, ['worker-kit/koa.mjs', ...args], { env: { PATH, HOME: home, KOA_WORKER_HOME: kbHome, FAKE_LOG: log, ...o.env } });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (status) => resolve({ status, out }));
      });
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const read = (f: string) => fs.readFileSync(f, 'utf8');
const git = (dir: string, ...a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).stdout;
const gitInit = (dir: string) => spawnSync('git', ['init', '-q'], { cwd: dir });
const cfgOf = (b: Box) => JSON.parse(read(path.join(b.kbHome, 'config.json')));
const real = (p: string) => fs.realpathSync(p);

describe('koa init / add / list', () => {
  it('init stores url (+ token, chmod 600), validates input, and can skip saving the token', async () => {
    const b = box();
    try {
      assert.equal((await b.kb(['init'])).status, 2);
      assert.equal((await b.kb(['init', '--url', 'not a url'])).status, 2);
      assert.equal((await b.kb(['init', '--url', URL_, '--token', TOKEN])).status, 0);
      const f = path.join(b.kbHome, 'config.json');
      assert.equal(fs.statSync(f).mode & 0o777, 0o600);
      assert.equal(fs.statSync(b.kbHome).mode & 0o777, 0o700);
      assert.deepEqual({ url: cfgOf(b).url, token: cfgOf(b).token }, { url: URL_, token: TOKEN });
      assert.equal((await b.kb(['init', '--url', URL_, '--token', 'other', '--no-save-token'])).status, 0);
      assert.equal(cfgOf(b).token, TOKEN, '--no-save-token leaves the saved token untouched');
      const b2 = box();
      try {
        assert.equal((await b2.kb(['init', '--url', URL_, '--token', TOKEN, '--no-save-token'])).status, 0);
        assert.equal(cfgOf(b2).token, '');
      } finally {
        b2.cleanup();
      }
    } finally {
      b.cleanup();
    }
  });

  it('add needs init first, refuses home/missing dirs, and registers by real path with only that folder touched', async () => {
    const b = box();
    try {
      const before = await b.kb(['add', b.proj, '--agent', 'claude']);
      assert.equal(before.status, 2);
      assert.match(before.out, /init/);
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      assert.equal((await b.kb(['add', path.join(b.root, 'nope'), '--agent', 'claude'])).status, 2);
      const home = await b.kb(['add', b.home, '--agent', 'claude']);
      assert.equal(home.status, 2);
      assert.match(home.out, /home hoặc thư mục gốc/);

      const link = path.join(b.root, 'link-to-proj');
      fs.symlinkSync(b.proj, link);
      const r = await b.kb(['add', link, '--project', 'billing', '--topic', 'Billing: API', '--agent', 'claude'], { fakes: ['claude'] });
      assert.equal(r.status, 0, r.out);
      assert.equal(cfgOf(b).folders.length, 1);
      assert.equal(cfgOf(b).folders[0].dir, real(b.proj), 'stored by real path');
      assert.ok(fs.existsSync(path.join(b.proj, '.claude/skills/koa-research/SKILL.md')));
      assert.deepEqual(fs.readdirSync(b.other), [], 'an unregistered folder is untouched');
      assert.deepEqual(fs.readdirSync(b.home), [], 'nothing global');

      const again = await b.kb(['add', b.proj, '--agent', 'claude'], { fakes: ['claude'] });
      assert.equal(again.status, 0);
      assert.equal(cfgOf(b).folders.length, 1, 're-adding the same folder does not duplicate it');
      assert.equal(cfgOf(b).folders[0].project, 'billing', 'earlier settings are kept when not repeated');
      assert.equal(cfgOf(b).folders[0].topic, 'Billing: API');
    } finally {
      b.cleanup();
    }
  });

  it('agents accumulate per folder; auto detects what is on PATH; list shows them (and --json)', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      assert.equal((await b.kb(['add', b.proj, '--agent', 'agy'], { fakes: ['agy'] })).status, 0);
      assert.equal((await b.kb(['add', b.proj, '--agent', 'codex'], { fakes: ['codex'] })).status, 0);
      assert.deepEqual(cfgOf(b).folders[0].agents.sort(), ['agy', 'codex']);
      const second = path.join(b.root, 'second');
      fs.mkdirSync(second);
      assert.equal((await b.kb(['add', second], { fakes: ['claude', 'codex'] })).status, 0, 'agent defaults to auto');
      assert.deepEqual(cfgOf(b).folders.find((f: { dir: string }) => f.dir === real(second)).agents.sort(), ['claude', 'codex']);
      const list = await b.kb(['list']);
      assert.match(list.out, new RegExp(real(b.proj).replace(/\//g, '\\/')));
      assert.match(list.out, /agent: agy, codex/);
      assert.equal(JSON.parse((await b.kb(['list', '--json'])).out).length, 2);
      assert.equal((await b.kb(['add', path.join(b.root, 'third')], { fakes: [] })).status, 2);
    } finally {
      b.cleanup();
    }
  });

  it('a failing agent is reported, exit code is 1, and only the successful agent is recorded', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      fs.mkdirSync(path.join(b.home, '.gemini/antigravity-cli'), { recursive: true });
      fs.writeFileSync(path.join(b.home, '.gemini/antigravity-cli/settings.json'), '{ broken');
      const r = await b.kb(['add', b.proj, '--agent', 'claude,agy'], { fakes: ['claude', 'agy'] });
      assert.equal(r.status, 1);
      assert.match(r.out, /\[agy\][\s\S]*FAILED/);
      assert.deepEqual(cfgOf(b).folders[0].agents, ['claude']);
    } finally {
      b.cleanup();
    }
  });

  it('a missing token fails only the agents that need one', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', URL_]);
      const r = await b.kb(['add', b.proj, '--agent', 'claude,codex'], { fakes: ['claude', 'codex'] });
      assert.equal(r.status, 1);
      assert.match(r.out, /cần token/);
      assert.deepEqual(cfgOf(b).folders[0].agents, ['codex'], 'codex in env-var mode needs no token on disk');
      const viaEnv = await b.kb(['add', b.proj, '--agent', 'claude'], { fakes: ['claude'], env: { KOA_TOKEN: TOKEN } });
      assert.equal(viaEnv.status, 0, 'KOA_TOKEN works when no token is saved');
    } finally {
      b.cleanup();
    }
  });

  it('--dry-run writes nothing, not even the registry', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      const r = await b.kb(['add', b.proj, '--agent', 'claude,codex,agy', '--dry-run'], { fakes: ['claude', 'codex', 'agy'] });
      assert.equal(r.status, 0);
      assert.deepEqual(fs.readdirSync(b.proj), []);
      assert.deepEqual(cfgOf(b).folders, []);
      assert.deepEqual(b.logLines().filter((l) => / mcp (add|remove)/.test(l)), []);
    } finally {
      b.cleanup();
    }
  });
});

describe('koa remove', () => {
  it('removing one agent keeps the other agent’s shared files and recomputes the git excludes', async () => {
    const b = box();
    try {
      gitInit(b.proj);
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      await b.kb(['add', b.proj, '--project', 'billing', '--agent', 'codex,agy'], { fakes: ['codex', 'agy'] });
      const ex = () => read(path.join(b.proj, '.git/info/exclude'));
      assert.ok(ex().includes('.codex/config.toml') && ex().includes('.agents/mcp_config.json'));

      const r = await b.kb(['remove', b.proj, '--agent', 'codex'], { fakes: ['codex', 'agy'] });
      assert.equal(r.status, 0, r.out);
      assert.ok(!fs.existsSync(path.join(b.proj, '.codex')), 'codex config and its empty directory are gone');
      assert.ok(fs.existsSync(path.join(b.proj, '.agents/skills/koa-research/SKILL.md')), 'shared skill stays for agy');
      assert.match(read(path.join(b.proj, 'AGENTS.md')), /koa-worker-kit:begin/, 'shared AGENTS.md block stays for agy');
      assert.ok(fs.existsSync(path.join(b.proj, '.agents/mcp_config.json')));
      assert.ok(!ex().includes('.codex/config.toml'), 'codex exclude entries removed');
      assert.ok(ex().includes('.agents/mcp_config.json'), 'agy exclude entries kept');
      assert.deepEqual(cfgOf(b).folders[0].agents, ['agy']);

      assert.equal((await b.kb(['remove', b.proj], { fakes: ['agy'] })).status, 0);
      assert.deepEqual(fs.readdirSync(b.proj).filter((f) => f !== '.git'), [], 'a folder with nothing of the user’s own is left empty');
      assert.ok(!ex().includes('koa-worker-kit'), 'exclude block removed entirely');
      assert.deepEqual(cfgOf(b).folders, []);
    } finally {
      b.cleanup();
    }
  });

  it('keeps the user’s own content: pre-existing AGENTS.md, CLAUDE.md, settings and other MCP servers survive a round trip', async () => {
    const b = box();
    try {
      gitInit(b.proj);
      fs.writeFileSync(path.join(b.proj, 'AGENTS.md'), '# Team rules\n\n- be nice\n');
      fs.mkdirSync(path.join(b.proj, '.claude'));
      fs.writeFileSync(path.join(b.proj, '.claude/settings.local.json'), JSON.stringify({ model: 'haiku', permissions: { allow: ['Bash(ls)'], deny: ['WebSearch'] } }));
      fs.mkdirSync(path.join(b.proj, '.agents'));
      fs.writeFileSync(path.join(b.proj, '.agents/mcp_config.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      assert.equal((await b.kb(['add', b.proj, '--project', 'billing', '--agent', 'claude,agy'], { fakes: ['claude', 'agy'] })).status, 0);
      assert.match(read(path.join(b.proj, 'AGENTS.md')), /Team rules[\s\S]*koa-worker-kit:begin/);

      assert.equal((await b.kb(['remove', b.proj], { fakes: ['claude', 'agy'] })).status, 0);
      assert.equal(read(path.join(b.proj, 'AGENTS.md')), '# Team rules\n\n- be nice\n', 'only the kit’s block was removed');
      const set = JSON.parse(read(path.join(b.proj, '.claude/settings.local.json')));
      assert.deepEqual(set, { model: 'haiku', permissions: { allow: ['Bash(ls)'], deny: ['WebSearch'] } }, 'user settings restored');
      assert.deepEqual(JSON.parse(read(path.join(b.proj, '.agents/mcp_config.json'))), { mcpServers: { other: { command: 'x' } } });
      assert.ok(!fs.existsSync(path.join(b.proj, 'CLAUDE.local.md')));
      assert.ok(!fs.existsSync(path.join(b.proj, '.claude/skills')));
      assert.ok(!fs.existsSync(path.join(b.proj, '.agents/skills')));
      assert.ok(b.logLines().some((l) => l === 'claude mcp remove --scope local koa'));
      assert.equal(git(b.proj, 'status', '--porcelain').replace(/.*\.claude\/\n?|.*\.agents\/\n?|.*AGENTS\.md\n?/g, '').trim(), '');
    } finally {
      b.cleanup();
    }
  });

  it('unregistered folder: exit 1; deleted folder: entry is dropped without touching disk', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', URL_, '--token', TOKEN]);
      assert.equal((await b.kb(['remove', b.proj])).status, 1);
      await b.kb(['add', b.proj, '--agent', 'agy'], { fakes: ['agy'] });
      fs.rmSync(b.proj, { recursive: true });
      const r = await b.kb(['remove', b.proj]);
      assert.equal(r.status, 0);
      assert.match(r.out, /không còn tồn tại/);
      assert.deepEqual(cfgOf(b).folders, []);
    } finally {
      b.cleanup();
    }
  });
});

describe('install.mjs --uninstall (low level)', () => {
  it('undoes a user-scope install exactly, leaving the user’s other settings', () => {
    const b = box();
    try {
      const claudeDir = path.join(b.home, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# mine\n');
      fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } }));
      const run = (extra: string[]) => spawnSync(process.execPath, ['worker-kit/install.mjs', '--scope', 'user', '--agent', 'claude', '--url', URL_, '--token', TOKEN, '--no-mcp', ...extra], { env: { PATH: '/usr/bin:/bin', HOME: b.home }, encoding: 'utf8' });
      assert.equal(run([]).status, 0);
      assert.equal(run(['--uninstall']).status, 0);
      assert.equal(read(path.join(claudeDir, 'CLAUDE.md')), '# mine\n');
      assert.deepEqual(JSON.parse(read(path.join(claudeDir, 'settings.json'))), { theme: 'dark', permissions: { allow: ['Bash(ls)'] } });
      assert.ok(!fs.existsSync(path.join(claudeDir, 'skills/koa-research')));
    } finally {
      b.cleanup();
    }
  });
});

describe('koa doctor / sync against a live gateway', () => {
  let env: TestEnv;
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    env = await testApp({ tokens: 'alice:tok-alice:billing', runner: new MockRunner(() => synthReply({ sufficient: false, l0: '' })) });
    srv = await listen(env.app);
  });
  after(async () => {
    await srv.close();
    env.cleanup();
  });

  it('reports a healthy setup, then pinpoints a bad token, a project without access, and a damaged folder; sync repairs it', async () => {
    const b = box();
    try {
      const url = `${srv.base}/mcp`;
      await b.kb(['init', '--url', url, '--token', 'tok-alice']);
      assert.equal((await b.kb(['add', b.proj, '--project', 'billing', '--agent', 'agy'], { fakes: ['agy'] })).status, 0);
      const ok = await b.kb(['doctor'], { fakes: ['agy'] });
      assert.equal(ok.status, 0, ok.out);
      assert.match(ok.out, /✓ gateway/);
      assert.match(ok.out, /✓ token \+ project "billing": hợp lệ/);
      assert.match(ok.out, /✓ agy: MCP "koa" trong \.agents\/mcp_config\.json/);
      assert.match(ok.out, /Tất cả ổn/);

      // damage the folder: the MCP entry disappears
      fs.rmSync(path.join(b.proj, '.agents/mcp_config.json'));
      const broken = await b.kb(['doctor'], { fakes: ['agy'] });
      assert.equal(broken.status, 1);
      assert.match(broken.out, /✗ agy: MCP "koa"/);
      assert.equal((await b.kb(['sync'], { fakes: ['agy'] })).status, 0);
      assert.equal((await b.kb(['doctor'], { fakes: ['agy'] })).status, 0, 'sync repaired it');

      // a project this token cannot access
      const other = path.join(b.root, 'gamma');
      fs.mkdirSync(other);
      await b.kb(['add', other, '--project', 'gamma', '--agent', 'agy'], { fakes: ['agy'] });
      const denied = await b.kb(['doctor'], { fakes: ['agy'] });
      assert.equal(denied.status, 1);
      assert.match(denied.out, /✗ token \+ project "gamma": token KHÔNG có quyền/);

      // a wrong token
      await b.kb(['init', '--url', url, '--token', 'wrong']);
      assert.match((await b.kb(['doctor'], { fakes: ['agy'] })).out, /✗ token[^\n]*401/);
    } finally {
      b.cleanup();
    }
  });

  it('sync pushes a rotated token into every registered folder', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      await b.kb(['add', b.proj, '--project', 'billing', '--agent', 'agy'], { fakes: ['agy'] });
      const f = path.join(b.proj, '.agents/mcp_config.json');
      assert.match(read(f), /tok-alice/);
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-rotated']);
      assert.match(read(f), /tok-alice/, 'nothing changes until sync');
      assert.equal((await b.kb(['sync'], { fakes: ['agy'] })).status, 0);
      assert.match(read(f), /tok-rotated/);
      assert.doesNotMatch(read(f), /tok-alice/);
    } finally {
      b.cleanup();
    }
  });

  it('unreachable gateway is a clear ✗, not a crash', async () => {
    const b = box();
    try {
      await b.kb(['init', '--url', 'http://127.0.0.1:1/mcp', '--token', 'x']);
      const r = await b.kb(['doctor']);
      assert.equal(r.status, 1);
      assert.match(r.out, /✗ gateway[^\n]*không kết nối được/);
    } finally {
      b.cleanup();
    }
  });
});

describe('koa add: lean by default, skill and rules only on request', () => {
  it('the default installs the connection only; list/doctor reflect it; --with-rules persists across sync; --no-rules returns to lean', async () => {
    const env = await testApp({ tokens: 'alice:tok-alice', runner: new MockRunner(() => synthReply({ sufficient: false, l0: '' })) });
    const srv = await listen(env.app);
    const b = box();
    try {
      gitInit(b.proj);
      fs.writeFileSync(path.join(b.proj, 'AGENTS.md'), '# Team rules\n');
      await b.kb(['init', '--url', `${srv.base}/mcp`, '--token', 'tok-alice']);
      const fakes = ['claude', 'codex', 'agy'];
      { const r = await b.kb(['add', b.proj, '--agent', 'claude,codex,agy'], { fakes, lean: true }); assert.equal(r.status, 0, r.out); }
      assert.equal(read(path.join(b.proj, 'AGENTS.md')), '# Team rules\n', 'the team’s file is untouched');
      assert.ok(!fs.existsSync(path.join(b.proj, '.claude/skills')) && !fs.existsSync(path.join(b.proj, 'CLAUDE.local.md')) && !fs.existsSync(path.join(b.proj, '.agents/skills')));
      assert.equal(cfgOf(b).folders[0].withRules, false);
      assert.doesNotMatch((await b.kb(['list'])).out, /skill\/quy tắc/);
      const doc = await b.kb(['doctor'], { fakes });
      assert.equal(doc.status, 0, doc.out);
      assert.doesNotMatch(doc.out, /skill|quy tắc/, 'lean mode does not look for files it never writes');

      { const r = await b.kb(['add', b.proj, '--agent', 'claude,codex,agy', '--with-rules'], { fakes, lean: true }); assert.equal(r.status, 0, r.out); }
      assert.equal(cfgOf(b).folders[0].withRules, true);
      assert.match((await b.kb(['list'])).out, /có skill\/quy tắc/);
      assert.ok(fs.existsSync(path.join(b.proj, '.claude/skills/koa-research/SKILL.md')));
      { const r = await b.kb(['sync'], { fakes }); assert.equal(r.status, 0, r.out); }
      assert.ok(fs.existsSync(path.join(b.proj, '.claude/skills/koa-research/SKILL.md')), 'sync keeps the chosen mode');
      const withRules = await b.kb(['doctor'], { fakes });
      assert.equal(withRules.status, 0, withRules.out);
      assert.match(withRules.out, /✓ claude: skill/);

      { const r = await b.kb(['add', b.proj, '--agent', 'claude,codex,agy', '--no-rules'], { fakes, lean: true }); assert.equal(r.status, 0, r.out); }
      assert.equal(cfgOf(b).folders[0].withRules, false);
      assert.ok(!fs.existsSync(path.join(b.proj, '.claude/skills')) && !fs.existsSync(path.join(b.proj, '.agents/skills')));
      assert.equal(read(path.join(b.proj, 'AGENTS.md')), '# Team rules\n');
      { const r = await b.kb(['sync'], { fakes }); assert.equal(r.status, 0, r.out); }
      assert.ok(!fs.existsSync(path.join(b.proj, '.claude/skills')), 'sync does not bring the files back');
    } finally {
      await srv.close();
      env.cleanup();
      b.cleanup();
    }
  });
});

describe('legacy kb registry migration', () => {
  it('with KOA_WORKER_HOME/KB_WORKER_HOME unset, ~/.kb-worker/config.json is picked up and sync writes ~/.koa-worker/config.json (chmod 600)', async () => {
    const b = box();
    try {
      const legacyDir = path.join(b.home, '.kb-worker');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'config.json'),
        JSON.stringify({ version: 1, url: URL_, token: TOKEN, agents: ['agy'], folders: [{ dir: real(b.proj), project: 'billing', topic: 'Billing: API', agents: ['agy'], withRules: true }] }),
      );
      // A runner that (unlike b.kb) does NOT set KOA_WORKER_HOME/KB_WORKER_HOME, so the registry
      // location falls back to $HOME/.koa-worker with the legacy ~/.kb-worker as its source.
      const fakeDir = path.join(b.root, 'fake-agy-migration');
      fs.mkdirSync(fakeDir, { recursive: true });
      fs.writeFileSync(path.join(fakeDir, 'agy'), '#!/bin/sh\necho "agy $*" >> "$FAKE_LOG"\ncase "$1" in --version) echo "fake 1.0"; exit 0;; esac\nexit 0\n', { mode: 0o755 });
      const runKoa = (args: string[]) =>
        new Promise<{ status: number | null; out: string }>((resolve) => {
          const c = spawn(process.execPath, ['worker-kit/koa.mjs', ...args], { env: { PATH: `${fakeDir}:/usr/bin:/bin`, HOME: b.home, FAKE_LOG: b.log } });
          let out = '';
          c.stdout.on('data', (d) => (out += d));
          c.stderr.on('data', (d) => (out += d));
          c.on('close', (status) => resolve({ status, out }));
        });

      const list = await runKoa(['list']);
      assert.equal(list.status, 0, list.out);
      assert.ok(list.out.includes(real(b.proj)), 'list picks up the legacy registered folder');
      assert.match(list.out, /agent: agy/);

      const sync = await runKoa(['sync']);
      assert.equal(sync.status, 0, sync.out);

      const migrated = path.join(b.home, '.koa-worker', 'config.json');
      assert.ok(fs.existsSync(migrated), 'sync writes the new registry location');
      assert.equal(fs.statSync(migrated).mode & 0o777, 0o600);
      const cfg = JSON.parse(read(migrated));
      assert.equal(cfg.url, URL_);
      assert.equal(cfg.token, TOKEN);
      assert.equal(cfg.folders.length, 1);
      assert.equal(cfg.folders[0].dir, real(b.proj));

      const mf = JSON.parse(read(path.join(b.proj, '.agents/mcp_config.json')));
      assert.deepEqual(mf.mcpServers.koa, { disabled: false, serverUrl: `${URL_}?project=billing`, headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(mf.mcpServers.kb, undefined, 'no legacy kb server is written');
    } finally {
      b.cleanup();
    }
  });
});
