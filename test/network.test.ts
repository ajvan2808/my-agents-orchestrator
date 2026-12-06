import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Agent, fetch as ufetch } from 'undici';
import { loadConfig } from '../src/config';
import { detectPublicIp, lanAddresses, publishedUrls } from '../src/network';
import { listen, testApp } from './helpers';

const lanIp = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;

describe('a valid token is the only gate', () => {
  it('a worker reaching the gateway over the network (non-loopback peer) works with its token and not without; admin stays hidden', { skip: !lanIp && 'no non-loopback IPv4 on this machine' }, async () => {
    const env = await testApp({ admin: 'adm', tokens: 'alice:tok-alice:alpha' });
    await new Promise<void>((r) => env.app.server.listen(0, '0.0.0.0', r));
    const port = (env.app.server.address() as { port: number }).port;
    const url = `http://${lanIp}:${port}`; // connecting to our own LAN address makes the peer a non-loopback address
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    const mcp = (token?: string) => fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: init });
    try {
      assert.equal((await fetch(`${url}/healthz`)).status, 200);
      assert.equal((await mcp('tok-alice')).status, 200, 'right token: allowed from any address');
      assert.equal((await mcp('wrong')).status, 401);
      assert.equal((await mcp()).status, 401);
      assert.equal((await fetch(`${url}/admin/api/stats`, { headers: { Authorization: 'Bearer adm' } })).status, 404, 'admin is not reachable over the network, even with its token');
      assert.equal((await fetch(`http://127.0.0.1:${port}/admin/api/stats`, { headers: { Authorization: 'Bearer adm' } })).status, 200);
    } finally {
      await new Promise<void>((r) => env.app.server.close(() => r()));
      env.cleanup();
    }
  });
});

const nic = (address: string, o: { internal?: boolean; family?: 'IPv4' | 'IPv6' } = {}) =>
  ({ address, family: o.family ?? 'IPv4', internal: o.internal ?? false, netmask: '', mac: '', cidr: null }) as os.NetworkInterfaceInfo;

describe('choosing which address to publish (same rules as PIA Cowork pickLanIP)', () => {
  it('skips link-local and the 198.18/15 tunnel range, loopback and IPv6', () => {
    assert.deepEqual(lanAddresses({ lo0: [nic('127.0.0.1', { internal: true })], utun: [nic('198.18.0.1')], en1: [nic('169.254.7.7')], v6: [nic('fe80::1', { family: 'IPv6' })], en0: [nic('192.168.1.6')] }), ['192.168.1.6']);
  });
  it('ranks 192.168 > 172.16/12 > 10/8 > everything else, even when a VPN is listed first', () => {
    assert.deepEqual(
      lanAddresses({ utun100: [nic('100.64.0.7')], a: [nic('10.20.30.40')], b: [nic('172.20.0.4')], c: [nic('192.168.1.6')], d: [nic('172.32.0.1')] }),
      ['192.168.1.6', '172.20.0.4', '10.20.30.40', '100.64.0.7', '172.32.0.1'],
    );
  });
  it('keeps the OS order among equally ranked addresses; nothing usable gives an empty list', () => {
    assert.deepEqual(lanAddresses({ a: [nic('10.0.0.9')], b: [nic('10.0.0.2')] }), ['10.0.0.9', '10.0.0.2']);
    assert.deepEqual(lanAddresses({ lo0: [nic('127.0.0.1', { internal: true })] }), []);
  });
  it('publishedUrls lists the best address first (a 10/8 LAN address before a 100.x VPN address)', () => {
    const urls = publishedUrls(loadConfig({}), { utun100: [nic('100.64.0.7')], en0: [nic('10.20.30.40')] });
    assert.deepEqual(urls, ['http://10.20.30.40:8787/mcp', 'http://100.64.0.7:8787/mcp']);
  });
});

describe('published address', () => {
  it('listens on every interface by default (no config); KOA_HOST narrows it', () => {
    assert.equal(loadConfig({}).host, '0.0.0.0');
    assert.equal(loadConfig({ KOA_HOST: '127.0.0.1' }).host, '127.0.0.1');
    assert.equal(loadConfig({ KOA_HOST: '10.1.1.1' }).host, '10.1.1.1');
  });

  it('rejects half-configured TLS at startup instead of silently serving plain HTTP', () => {
    assert.throws(() => loadConfig({ KOA_TLS_CERT: '/x.pem' }), /KOA_TLS_CERT and KOA_TLS_KEY/);
    assert.throws(() => loadConfig({ KOA_TLS_KEY: '/x.pem' }), /KOA_TLS_CERT and KOA_TLS_KEY/);
  });

  it('KB_* env vars still work as a fallback when KOA_* are unset, and KOA_* wins when both are set', () => {
    assert.equal(loadConfig({ KB_HOST: '127.0.0.1' }).host, '127.0.0.1');
    assert.equal(loadConfig({ KB_HOST: '127.0.0.1', KOA_HOST: '10.9.9.9' }).host, '10.9.9.9');
    assert.equal(loadConfig({ KB_PORT: '9001' }).port, 9001);
    assert.equal(loadConfig({ KB_MODE: 'vps' }).mode, 'vps');
    assert.equal(loadConfig({ KB_PUBLIC_URL: 'https://example.test/' }).publicUrl, 'https://example.test/');
    assert.equal(loadConfig({ KB_ADMIN_TOKEN: 'adm-legacy' }).adminToken, 'adm-legacy');
    assert.equal(loadConfig({ KB_TOKENS: 'alice:tok-a' }).tokens.size, 1);
    assert.equal(loadConfig({ KB_TLS_CERT: '/c.pem', KB_TLS_KEY: '/k.pem' }).tlsCert, '/c.pem');
    assert.throws(() => loadConfig({ KB_TLS_CERT: '/x.pem' }), /KOA_TLS_CERT and KOA_TLS_KEY/);
  });

  it('publishes nothing while loopback-only, the real LAN address when remote, and honours a public URL / TLS', () => {
    assert.deepEqual(publishedUrls(loadConfig({ KOA_HOST: '127.0.0.1' })), []);
    assert.deepEqual(publishedUrls(loadConfig({ KOA_HOST: '10.1.1.1', KOA_PORT: '9000' })), ['http://10.1.1.1:9000/mcp']);
    assert.deepEqual(publishedUrls(loadConfig({ KOA_PUBLIC_URL: 'https://koa.corp.example/' })), ['https://koa.corp.example/mcp']);
    assert.deepEqual(publishedUrls(loadConfig({ KOA_PUBLIC_URL: 'https://koa.corp.example/mcp' })), ['https://koa.corp.example/mcp']);
    const wild = publishedUrls(loadConfig({}));
    for (const u of wild) assert.match(u, /^http:\/\/\d+\.\d+\.\d+\.\d+:8787\/mcp$/);
    if (lanIp) assert.ok(wild.includes(`http://${lanIp}:8787/mcp`));
    assert.ok(publishedUrls(loadConfig({ KOA_HOST: '10.1.1.1', KOA_TLS_CERT: '/c', KOA_TLS_KEY: '/k' }))[0].startsWith('https://'));
  });

  it('the admin API reports the address to give workers (what the dashboard shows)', async () => {
    const env = await testApp({ admin: 'adm', cfg: { host: '10.1.1.1', port: 8787 } });
    const srv = await listen(env.app);
    try {
      const r = await fetch(`${srv.base}/admin/api/network`, { headers: { Authorization: 'Bearer adm' } });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { mode: 'local', host: '10.1.1.1', port: 8787, tls: false, urls: ['http://10.1.1.1:8787/mcp'], projects: ['alpha'] }); // projects that hold knowledge: the dashboard prefills it when creating a worker
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});

describe('serving HTTPS directly (no reverse proxy needed)', () => {
  it('speaks TLS when a certificate is configured, and no longer answers plain HTTP', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-tls-'));
    const cert = path.join(dir, 'c.pem');
    const key = path.join(dir, 'k.pem');
    const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    if (gen.status !== 0) return t.skip('openssl not available');
    const env = await testApp({ tokens: 'alice:tok-alice', cfg: { tlsCert: cert, tlsKey: key } });
    await new Promise<void>((r) => env.app.server.listen(0, '127.0.0.1', r));
    const port = (env.app.server.address() as { port: number }).port;
    const trusting = new Agent({ connect: { ca: fs.readFileSync(cert) } });
    try {
      const ok = await ufetch(`https://127.0.0.1:${port}/healthz`, { dispatcher: trusting });
      assert.equal(ok.status, 200);
      const initBody = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
      const mcp = await ufetch(`https://127.0.0.1:${port}/mcp`, { method: 'POST', dispatcher: trusting, headers: { Authorization: 'Bearer tok-alice', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(initBody) });
      assert.equal(mcp.status, 200, 'the worker protocol works over TLS');
      await assert.rejects(ufetch(`https://127.0.0.1:${port}/healthz`), (e: { cause?: { code?: string } }) => /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/.test(String(e.cause?.code)), 'an untrusted certificate is refused by default');
      await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), 'plain HTTP is not served on the TLS port');
      assert.equal(publishedUrls(env.app.kb.cfg).every((u) => u.startsWith('https://')), true);
    } finally {
      await trusting.close();
      await new Promise<void>((r) => env.app.server.close(() => r()));
      env.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KOA_MODE=vps', () => {
  const nets = { eth0: [{ address: '10.128.0.3', family: 'IPv4', internal: false }] } as unknown as Parameters<typeof publishedUrls>[1];
  it('local mode (default) publishes the LAN address; vps mode refuses to publish a private one', () => {
    assert.deepEqual(publishedUrls(loadConfig({ KOA_PORT: '8787' }), nets), ['http://10.128.0.3:8787/mcp']);
    assert.deepEqual(publishedUrls(loadConfig({ KOA_PORT: '8787', KOA_MODE: 'vps' }), nets), []);
  });
  it('vps mode uses KOA_PUBLIC_URL, and still publishes a genuinely public interface address', () => {
    assert.deepEqual(publishedUrls(loadConfig({ KOA_MODE: 'vps', KOA_PUBLIC_URL: 'http://34.1.2.3:8787' }), nets), ['http://34.1.2.3:8787/mcp']);
    const pub = { eth0: [{ address: '34.1.2.3', family: 'IPv4', internal: false }] } as unknown as Parameters<typeof publishedUrls>[1];
    assert.deepEqual(publishedUrls(loadConfig({ KOA_PORT: '8787', KOA_MODE: 'vps' }), pub), ['http://34.1.2.3:8787/mcp']);
  });
  it('detectPublicIp reads the GCP metadata external IP (sending the Metadata-Flavor header) and returns "" when unreachable', async () => {
    let flavor = '';
    const srv = http.createServer((req, res) => { flavor = String(req.headers['metadata-flavor']); res.end('34.9.9.9'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      assert.equal(await detectPublicIp({ gce: `http://127.0.0.1:${port}/ip`, aws: 'http://127.0.0.1:1/latest' }), '34.9.9.9');
      assert.equal(flavor, 'Google');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    assert.equal(await detectPublicIp({ gce: 'http://127.0.0.1:1/ip', aws: 'http://127.0.0.1:1/latest' }), '');
  });
});

describe('worker last contact', () => {
  it('the Workers list shows "never" until a worker authenticates, then the time of its last contact; a bad token does not count', async () => {
    const env = await testApp({ admin: 'adm', tokens: 'alice:tok-alice:alpha' });
    const srv = await listen(env.app);
    const list = async () => ((await (await fetch(`${srv.base}/admin/api/workers`, { headers: { Authorization: 'Bearer adm' } })).json()) as Array<{ name: string; last_seen: string | null }>).find((w) => w.name === 'alice')!;
    try {
      assert.equal((await list()).last_seen, null);
      assert.equal((await fetch(`${srv.base}/profile`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
      assert.equal((await list()).last_seen, null, 'a rejected token is not a contact');
      assert.equal((await fetch(`${srv.base}/profile`, { headers: { Authorization: 'Bearer tok-alice' } })).status, 200);
      assert.ok(Date.now() - Date.parse((await list()).last_seen!) < 5000);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});
