import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { extractText, ingestUpload, listUploads, saveUpload } from '../src/uploads';
import { MockRunner, synthReply, testApp, type TestEnv, listen } from './helpers';

const digest = (cards: object[], summary = 'Tài liệu thử') => JSON.stringify({ summary, cards });

describe('uploads: any file -> indexed + the orchestrator agent writes cards', () => {
  let env: TestEnv;
  before(async () => {
    env = await testApp({ runner: new MockRunner(), admin: 'adm' });
  });
  after(() => env.cleanup());

  it('text file: saved, searchable at once, agent reads it and stores verified cards; bad quotes are dropped', async () => {
    const doc = '# Quy trình\n\nHotfix khẩn cần 2 người duyệt và rollback bằng script rb-hotfix-v3.sh trong 30 phút.\n';
    env.runner.handler = (req) => {
      assert.equal(req.purpose, 'ingest');
      assert.deepEqual(req.tools, ['Read', 'Grep', 'Glob']);
      return digest([
        { questions: ['Hotfix khẩn cần mấy người duyệt?'], tags: ['hotfix'], l0: 'Cần 2 người duyệt; rollback bằng rb-hotfix-v3.sh trong 30 phút.', citations: [{ ref: 'quy-trinh.md', quote: 'rollback bằng script rb-hotfix-v3.sh trong 30 phút' }] },
        { questions: ['Bịa'], l0: 'Thẻ có trích dẫn sai.', citations: [{ ref: 'quy-trinh.md', quote: 'câu này không có trong file' }] },
        { questions: ['Ngoài thư mục'], l0: 'Đọc file ngoài.', citations: [{ ref: '../../../etc/hosts', quote: 'localhost' }] },
      ]);
    };
    const row = await saveUpload(env.app.kb, 'quy-trinh.md', Buffer.from(doc), 'temenos');
    assert.equal(row.status, 'uploaded');
    const chunks = env.app.kb.db.prepare("SELECT COUNT(*) n FROM chunks WHERE source_id = 'uploads-temenos'").get() as { n: number };
    assert.ok(chunks.n > 0, 'indexed for search immediately');
    const done = await ingestUpload(env.app.kb, row.id);
    assert.equal(done.status, 'done');
    assert.equal(done.cards, 1, 'only the card with a verified quote is kept');
    const card = env.app.kb.db.prepare("SELECT * FROM cards WHERE project = 'temenos'").get() as Record<string, unknown>;
    assert.equal(card.origin, 'doc');
    assert.match(String(card.sources), /uploads-temenos/);
    assert.match(done.note ?? '', /2 thẻ bị bỏ/);
  });

  it('deleting the upload removes the file, its chunks and its cards', async () => {
    const up = listUploads(env.app.kb)[0];
    const l = await listen(env.app);
    try {
      const r = await fetch(`${l.base}/admin/api/uploads/${up.id}`, { method: 'DELETE', headers: { Authorization: 'Bearer adm' } });
      assert.equal(r.status, 200);
    } finally {
      await l.close();
    }
    assert.equal(listUploads(env.app.kb).length, 0);
    assert.equal((env.app.kb.db.prepare("SELECT COUNT(*) n FROM cards WHERE project = 'temenos'").get() as { n: number }).n, 0);
    assert.equal((env.app.kb.db.prepare("SELECT COUNT(*) n FROM chunks WHERE source_id = 'uploads-temenos'").get() as { n: number }).n, 0);
    assert.ok(!fs.existsSync(path.join(env.app.kb.cfg.dataDir, 'uploads', 'temenos', up.id)));
  });

  it('HTTP: raw PUT upload through the admin API, then the agent runs in the background', async () => {
    env.runner.handler = () => digest([{ questions: ['Câu hỏi?'], l0: 'Trả lời.', citations: [{ ref: 'ghi-chu.txt', quote: 'Mật khẩu server là hỏi anh Thông' }] }]);
    const l = await listen(env.app);
    try {
      const put = await fetch(`${l.base}/admin/api/uploads?name=${encodeURIComponent('ghi-chu.txt')}&project=shared`, { method: 'PUT', headers: { Authorization: 'Bearer adm' }, body: 'Mật khẩu server là hỏi anh Thông, không ghi vào repo.' });
      assert.equal(put.status, 201);
      const { id } = (await put.json()) as { id: string };
      const t0 = Date.now();
      let row = listUploads(env.app.kb).find((u) => u.id === id)!;
      while (row.status === 'uploaded' || row.status === 'reading') {
        if (Date.now() - t0 > 5000) throw new Error('agent did not finish');
        await new Promise((r) => setTimeout(r, 50));
        row = listUploads(env.app.kb).find((u) => u.id === id)!;
      }
      assert.equal(row.status, 'done');
      assert.equal((await fetch(`${l.base}/admin/api/uploads`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
      assert.equal((await fetch(`${l.base}/admin/api/uploads?name=..%2F..%2Fx&project=shared`, { method: 'PUT', headers: { Authorization: 'Bearer adm' }, body: 'x' })).status, 201, 'a path in the name is reduced to its file name');
      assert.ok(listUploads(env.app.kb).some((u) => u.name === 'x'));
    } finally {
      await l.close();
    }
  });

  it('empty files are rejected; failed agent runs are recorded and can be retried', async () => {
    await assert.rejects(saveUpload(env.app.kb, 'a.txt', Buffer.alloc(0), 'shared'), /empty/);
    const row = await saveUpload(env.app.kb, 'b.txt', Buffer.from('nội dung quan trọng của tài liệu b'), 'shared');
    env.runner.handler = () => 'not json';
    assert.equal((await ingestUpload(env.app.kb, row.id)).status, 'failed');
    env.runner.handler = () => digest([{ questions: ['b là gì?'], l0: 'Tài liệu b.', citations: [{ ref: 'b.txt', quote: 'nội dung quan trọng của tài liệu b' }] }]);
    assert.equal((await ingestUpload(env.app.kb, row.id)).status, 'done');
  });

  it('extracts text from docx and expands zip files', async function () {
    try {
      execFileSync('zip', ['-v'], { stdio: 'ignore' });
    } catch {
      return; // no zip tool on this machine
    }
    const tmp = path.join(env.tmp, 'office');
    fs.mkdirSync(path.join(tmp, 'word'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'word/document.xml'), '<w:document><w:p><w:r><w:t>Quy định nghỉ phép: 12 ngày mỗi năm.</w:t></w:r></w:p></w:document>');
    execFileSync('zip', ['-q', '-r', path.join(tmp, 'x.docx'), 'word'], { cwd: tmp });
    assert.match(await extractText(path.join(tmp, 'x.docx')), /nghỉ phép: 12 ngày/);
    fs.writeFileSync(path.join(tmp, 'inner.md'), '# Bên trong zip\n\nGiá trị nội bộ: 4242.\n');
    execFileSync('zip', ['-q', path.join(tmp, 'bundle.zip'), 'inner.md'], { cwd: tmp });
    env.runner.handler = () => digest([]);
    const row = await saveUpload(env.app.kb, 'bundle.zip', fs.readFileSync(path.join(tmp, 'bundle.zip')), 'shared');
    assert.match(row.note ?? '', /giải nén/);
    const hit = env.app.kb.db.prepare("SELECT COUNT(*) n FROM chunks WHERE source_id = 'uploads-shared' AND path LIKE '%inner.md'").get() as { n: number };
    assert.ok(hit.n > 0, 'files inside the zip are searchable');
  });
});
