import os from 'node:os';
import type { Config } from './config';

export const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';

type Nets = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

// Non-internal IPv4 that are never a reachable LAN address: link-local (169.254/16) and the RFC 2544 benchmark range
// (198.18/15) that some tunnel adapters use. Advertising one of them is how a worker ends up with an address that cannot work.
const unreachable = (a: string) => a.startsWith('169.254.') || /^198\.(18|19)\./.test(a);

/** RFC 1918 private ranges: reachable only from inside the same network, so never a public address. */
export const isPrivateIPv4 = (a: string) => a.startsWith('10.') || a.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(a);

/** Lower is better: the home/office ranges first (192.168/16 is the most common LAN), then 172.16/12, then 10/8 (often carved up by VPNs). */
const rank = (a: string) => (a.startsWith('192.168.') ? 0 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 1 : a.startsWith('10.') ? 2 : 3);

/**
 * Candidate LAN addresses, best first. Same selection rules as PIA Cowork's WebUI (web-host `pickLanIP`): skip loopback, IPv6,
 * link-local and benchmark ranges; prefer 192.168 > 172.16/12 > 10/8; everything else (VPN/CGNAT 100.64/10, public) last;
 * keep the OS order among equals. Pure over the interface map so it can be tested.
 */
export function lanAddresses(nets: Nets): string[] {
  const found: string[] = [];
  for (const addrs of Object.values(nets)) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal && !unreachable(a.address)) found.push(a.address);
  }
  return found.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map((x) => x.a);
}

/** Addresses workers should use to reach this gateway, best first, e.g. ["http://192.168.1.6:8787/mcp"]. Empty while it only listens on loopback. */
export function publishedUrls(cfg: Config, nets: Nets = os.networkInterfaces()): string[] {
  const scheme = cfg.tlsCert && cfg.tlsKey ? 'https' : 'http';
  if (cfg.publicUrl) return [`${cfg.publicUrl.replace(/\/+$/, '').replace(/\/mcp$/, '')}/mcp`];
  if (isLoopbackHost(cfg.host)) return [];
  if (cfg.host !== '0.0.0.0' && cfg.host !== '::') return [`${scheme}://${cfg.host}:${cfg.port}/mcp`];
  // On a VPS every detected address is a private cloud-network one that workers outside cannot reach: publish none rather than a wrong one.
  const addrs = cfg.mode === 'vps' ? lanAddresses(nets).filter((a) => !isPrivateIPv4(a)) : lanAddresses(nets);
  return addrs.map((a) => `${scheme}://${a}:${cfg.port}/mcp`);
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

async function tryGet(url: string, init: RequestInit): Promise<string> {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(1500) });
    const t = r.ok ? (await r.text()).trim() : '';
    return IPV4.test(t) ? t : '';
  } catch {
    return '';
  }
}

/**
 * The VM's external IPv4 from the cloud metadata service (link-local, so nothing leaves the host): GCP, then AWS (IMDSv2).
 * Empty when not on a cloud VM or the VM has no external address. `urls` is overridable for tests.
 */
export async function detectPublicIp(urls = { gce: 'http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip', aws: 'http://169.254.169.254/latest' }): Promise<string> {
  const gce = await tryGet(urls.gce, { headers: { 'Metadata-Flavor': 'Google' } });
  if (gce) return gce;
  try {
    const tok = await (await fetch(`${urls.aws}/api/token`, { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' }, signal: AbortSignal.timeout(1500) })).text();
    return await tryGet(`${urls.aws}/meta-data/public-ipv4`, { headers: { 'X-aws-ec2-metadata-token': tok } });
  } catch {
    return '';
  }
}
