import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setMeta } from '../src/db';
import { CHILD_MAX, chunkFile } from '../src/chunker';
import { globToRegExp, htmlToMarkdown } from '../src/net';
import { buildContext, quoteAppears, searchChunks } from '../src/rag';
import { deleteSource, getSource, syncDue, syncSource, upsertSource } from '../src/sources';
import { type TestEnv, testApp } from './helpers';

describe('chunker', () => {
  it('markdown: heading breadcrumbs, no headings inside code fences, bounded children', () => {
    const md = ['# Guide', 'intro text', '## Install', 'run it', '```', '# not a heading', '```', '## Usage', 'x'.repeat(3000)].join('\n');
    const parents = chunkFile('guide.md', md);
    assert.deepEqual(parents.map((p) => p.heading.replace(/ \(\d+\/\d+\)$/, '')), ['Guide', 'Guide › Install', 'Guide › Usage']);
    assert.ok(parents.every((p) => p.children.every((c) => c.text.length <= CHILD_MAX)));
    assert.ok(parents[1].text.includes('# not a heading'));
  });
  it('code: splits at symbol boundaries', () => {
    const pad = '  // padding line to make this block big enough to be split\n'.repeat(8);
    const src = `export function alpha() {\n${pad}}\n\nexport function beta() {\n${pad}}\n\nclass Gamma {\n${pad}}\n`;
    const parents = chunkFile('a.ts', src);
    assert.equal(parents.length, 3);
    assert.match(parents[0].heading, /function alpha/);
    assert.match(parents[2].heading, /class Gamma/);
  });
  it('empty files yield nothing', () => assert.deepEqual(chunkFile('x.md', '  \n '), []));
});

describe('helpers', () => {
  it('htmlToMarkdown keeps main content and drops chrome', () => {
    const { title, text } = htmlToMarkdown('<html><head><title>T</title><script>evil()</script></head><body><nav>menu</nav><main><h1>Hello</h1><p>World &amp; co</p><ul><li>one</li></ul><pre>code()</pre></main><footer>f</footer></body></html>');
    assert.equal(title, 'T');
    assert.match(text, /# Hello/);
    assert.match(text, /World & co/);
    assert.match(text, /- one/);
    assert.match(text, /```\ncode\(\)\n```/);
    assert.doesNotMatch(text, /menu|evil|\bf\b/);
  });
  it('globToRegExp', () => {
    assert.ok(globToRegExp('docs/**').test('docs/a/b.md'));
    assert.ok(globToRegExp('docs/*.md').test('docs/a.md'));
    assert.ok(!globToRegExp('docs/*.md').test('docs/a/b.md'));
  });
  it('quoteAppears ignores case/punctuation but rejects short or missing quotes', () => {
    assert.ok(quoteAppears('Run `make ship` now', 'then run make ship now, ok'));
    assert.ok(!quoteAppears('ok', 'ok'));
    assert.ok(!quoteAppears('something else entirely', 'run make ship'));
  });
});

describe('dir source', () => {
  let env: TestEnv;
  let dir: string;
  before(async () => {
    env = await testApp();
    dir = path.join(env.tmp, 'repo');
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/a.md'), '# Alpha\n\nThe alpha service listens on port 4100.\n');
    fs.writeFileSync(path.join(dir, 'docs/b.md'), '# Beta\n\nThe beta worker retries three times.\n');
    fs.writeFileSync(path.join(dir, 'src.ts'), 'export function gamma() {\n  return 42;\n}\n');
    fs.writeFileSync(path.join(dir, 'node_modules/x/ignored.md'), '# Ignored\n\nnever indexed\n');
    fs.writeFileSync(path.join(dir, 'image.png'), Buffer.from([0, 1, 2, 3]));
  });
  after(() => env.cleanup());

  it('validates input', () => {
    const kb = env.app.kb;
    assert.throws(() => upsertSource(kb, { id: 'Bad ID', type: 'dir', location: dir }), /source id/);
    assert.throws(() => upsertSource(kb, { id: 'x', type: 'dir', location: 'relative/path' }), /absolute/);
    assert.throws(() => upsertSource(kb, { id: 'x', type: 'web', location: 'ftp://x' }), /http/);
    assert.throws(() => upsertSource(kb, { id: 'x', type: 'git', location: '--upload-pack=evil' }), /invalid/);
  });

  it('indexes text/code, skips noise, and is incremental', async () => {
    const kb = env.app.kb;
    upsertSource(kb, { id: 'repo', type: 'dir', location: dir });
    const first = await syncSource(kb, 'repo');
    assert.equal(first.files, 3, 'a.md, b.md, src.ts (no node_modules, no binary)');
    assert.equal(first.changed, 3);
    assert.equal(getSource(kb, 'repo')!.status, 'ok');

    const second = await syncSource(kb, 'repo');
    assert.equal(second.changed, 0, 'nothing re-embedded when nothing changed');

    fs.writeFileSync(path.join(dir, 'docs/a.md'), '# Alpha\n\nThe alpha service listens on port 4200.\n');
    fs.rmSync(path.join(dir, 'docs/b.md'));
    const third = await syncSource(kb, 'repo');
    assert.equal(third.changed, 1);
    assert.equal(third.removed, 1);
    const hits = await searchChunks(kb, 'which port does alpha service listen on', [], 5);
    assert.ok(hits.length > 0);
    assert.match(hits[0].text, /4200/);
    assert.ok(!(await searchChunks(kb, 'beta worker retries', [], 5)).some((h) => /beta worker/.test(h.text)), 'removed file is gone from the index');
  });

  it('retrieval respects enabled flag and project ACL; context is labelled and budgeted', async () => {
    const kb = env.app.kb;
    const hits = await searchChunks(kb, 'alpha service port', [], 5);
    const ctx = buildContext(hits, 3000);
    assert.match(ctx.text, /^\[S1\] repo:docs\/a\.md/);
    assert.equal(ctx.refs[0].label, 'S1');
    assert.equal(ctx.refs[0].fileHash.length, 40);
    assert.deepEqual(buildContext(hits, 1).refs.length, 1, 'always keeps at least one block, then respects the budget');

    upsertSource(kb, { id: 'repo', type: 'dir', location: dir, enabled: false });
    assert.deepEqual(await searchChunks(kb, 'alpha service port', [], 5), []);
    upsertSource(kb, { id: 'repo', type: 'dir', location: dir, enabled: true, project: 'alpha' });
    assert.deepEqual(await searchChunks(kb, 'alpha service port', [], 5), [], 'private to project alpha');
    assert.ok((await searchChunks(kb, 'alpha service port', ['alpha'], 5)).length > 0);
    upsertSource(kb, { id: 'repo', type: 'dir', location: dir, project: 'shared' });
  });

  it('allow globs restrict what is indexed; delete removes chunks and vectors', async () => {
    const kb = env.app.kb;
    upsertSource(kb, { id: 'only-docs', type: 'dir', location: dir, allow: ['docs/**'] });
    assert.equal((await syncSource(kb, 'only-docs')).files, 1);
    await deleteSource(kb, 'only-docs');
    assert.equal((kb.db.prepare("SELECT COUNT(*) c FROM chunks WHERE source_id = 'only-docs'").get() as { c: number }).c, 0);
    assert.equal(getSource(kb, 'only-docs'), null);
  });

  it('errors are recorded on the source and do not crash syncDue', async () => {
    const kb = env.app.kb;
    upsertSource(kb, { id: 'gone', type: 'dir', location: path.join(env.tmp, 'does-not-exist'), refreshMin: 1 });
    await assert.rejects(syncSource(kb, 'gone'), /not a directory/);
    assert.equal(getSource(kb, 'gone')!.status, 'error');
    assert.deepEqual(await syncDue(kb), [], 'failed source is skipped, not thrown');
  });

  it('a changed embedder invalidates vectors and forces a re-index', async () => {
    const kb = env.app.kb;
    setMeta(kb.db, 'embedder', 'some-other-model');
    await kb.init();
    assert.equal((kb.db.prepare('SELECT COUNT(*) c FROM files').get() as { c: number }).c, 0);
    assert.equal((kb.db.prepare('SELECT COUNT(*) c FROM vectors').get() as { c: number }).c, 0);
    const again = await syncSource(kb, 'repo');
    assert.ok(again.changed >= 2, 're-embedded everything');
  });
});

describe('git source', () => {
  it('clones, then picks up new commits', async () => {
    const env = await testApp();
    try {
      const repo = path.join(env.tmp, 'origin');
      fs.mkdirSync(repo);
      const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
      git('init', '-q');
      fs.writeFileSync(path.join(repo, 'README.md'), '# Project\n\nUse `npm run build` to build.\n');
      git('add', '.');
      git('commit', '-qm', 'one');
      const kb = env.app.kb;
      upsertSource(kb, { id: 'gitsrc', type: 'git', location: repo });
      assert.equal((await syncSource(kb, 'gitsrc')).files, 1);
      fs.writeFileSync(path.join(repo, 'README.md'), '# Project\n\nUse `npm run build:prod` to build.\n');
      fs.writeFileSync(path.join(repo, 'NOTES.md'), '# Notes\n\nExtra file.\n');
      git('add', '.');
      git('commit', '-qm', 'two');
      const st = await syncSource(kb, 'gitsrc');
      assert.equal(st.files, 2);
      assert.equal(st.changed, 2);
      assert.match((await searchChunks(kb, 'npm run build prod', [], 3))[0].text, /build:prod/);
    } finally {
      env.cleanup();
    }
  });
});

describe('web source', () => {
  let srv: http.Server;
  let base = '';
  before(async () => {
    const pages: Record<string, string> = {
      '/robots.txt': 'User-agent: *\nDisallow: /docs/secret',
      '/docs/index.html': '<html><title>Docs</title><body><main><h1>Docs home</h1><a href="/docs/a.html">A</a> <a href="/docs/secret.html">S</a> <a href="/other/x.html">X</a> <a href="https://elsewhere.invalid/">E</a></main></body></html>',
      '/docs/a.html': '<html><title>A page</title><body><nav>nav</nav><main><h1>Timeouts</h1><p>Set TIMEOUT=30 to extend the request timeout.</p></main></body></html>',
      '/docs/secret.html': '<html><body><main><h1>Secret</h1><p>not for crawlers</p></main></body></html>',
      '/other/x.html': '<html><body><main><h1>Out of scope</h1></main></body></html>',
    };
    srv = http.createServer((req, res) => {
      const body = pages[req.url ?? ''];
      if (!body) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': req.url!.endsWith('.txt') ? 'text/plain' : 'text/html' }).end(body);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  after(() => srv.close());

  it('crawls within scope, obeys robots.txt, and does not delete pages on a truncated crawl', async () => {
    const env = await testApp();
    try {
      const kb = env.app.kb;
      upsertSource(kb, { id: 'site', type: 'web', location: `${base}/docs/index.html` });
      const st = await syncSource(kb, 'site');
      assert.equal(st.files, 2, 'index + a.html only (secret disallowed, other/ and external out of scope)');
      const hits = await searchChunks(kb, 'how to extend the request timeout', [], 3);
      assert.match(hits[0].text, /TIMEOUT=30/);
      assert.equal(hits[0].path, `${base}/docs/a.html`);

      upsertSource(kb, { id: 'site', type: 'web', location: `${base}/docs/index.html`, maxPages: 1 });
      const truncated = await syncSource(kb, 'site');
      assert.equal(truncated.files, 1);
      assert.equal(truncated.removed, 0, 'an incomplete crawl must not delete pages it simply did not reach');
      assert.equal((kb.db.prepare("SELECT COUNT(*) c FROM files WHERE source_id = 'site'").get() as { c: number }).c, 2);
    } finally {
      env.cleanup();
    }
  });
});
