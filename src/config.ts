import path from 'node:path';
import { createHash } from 'node:crypto';

export interface Worker {
  name: string;
  /** Projects this worker may read. 'shared' is always readable. */
  projects: string[];
}

export interface Config {
  /** Knowledge root: contains cards/ */
  root: string;
  dbFile: string;
  inboxDir: string;
  /** Mirrors of git/web sources live here. */
  dataDir: string;
  port: number;
  /** Interface to bind. Default 127.0.0.1; set to the VPN address (e.g. 10.10.0.2) or 0.0.0.0 deliberately. */
  host: string;
  /** sha256(token) -> worker. Static workers from env; more can be created in the dashboard. */
  tokens: Map<string, Worker>;
  /** Dashboard/admin API token. Admin API is disabled when empty. */
  adminToken: string;
  /**
   * Where the dashboard and admin API may be reached from. 'local' (default): only directly from this machine (loopback, and
   * not through a reverse proxy/tunnel, which is detected by forwarding headers). 'any': from any address (e.g. a trusted LAN).
   * Workers' /mcp and /probe endpoints are always reachable; they need a worker token.
   */
  adminFrom: 'local' | 'any';
  /** PEM files for serving HTTPS directly (both required). Without them the gateway speaks plain HTTP. */
  tlsCert: string;
  tlsKey: string;
  /** Address workers should use if it differs from what the machine can detect (e.g. a DNS name or a reverse proxy). */
  publicUrl: string;
  /**
   * 'local' (default): workers are on the same LAN, so the machine's LAN addresses are published. 'vps': the gateway runs on a cloud host,
   * where the detected addresses are private and unreachable from outside, so only a public address (KOA_PUBLIC_URL, or the cloud
   * metadata service's external IP) is published.
   */
  mode: 'local' | 'vps';
  claudeBin: string;
  /** 'hash' (no deps, offline) | 'transformers:<hf-model-id>' (needs @huggingface/transformers) */
  embedder: string;
  /** Commit card changes if the knowledge root is a git repository. */
  gitCommit: boolean;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * KOA_TOKENS="alice:tokenA:projX+projY,bob:tokenB" (KB_TOKENS also accepted as fallback)
 * Third field (projects) is optional; default is shared-only.
 */
export function parseTokens(spec: string | undefined): Map<string, Worker> {
  const out = new Map<string, Worker>();
  for (const part of (spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, token, projects] = part.split(':');
    if (!name || !token) throw new Error(`Bad KOA_TOKENS entry (want name:token[:p1+p2]): "${part}"`);
    out.set(hashToken(token), { name, projects: projects ? projects.split('+') : [] });
  }
  return out;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Config> = {},
): Config {
  const cfg: Config = {
    root: path.resolve(env.KOA_ROOT ?? env.KB_ROOT ?? './knowledge'),
    dbFile: path.resolve(env.KOA_DB ?? env.KB_DB ?? './data/index.db'),
    inboxDir: path.resolve(env.KOA_INBOX ?? env.KB_INBOX ?? './inbox'),
    dataDir: path.resolve(env.KOA_DATA ?? env.KB_DATA ?? './data'),
    port: Number(env.KOA_PORT ?? env.KB_PORT ?? 8787),
    // Reachable from other machines by default: a valid worker token is the only gate. KOA_HOST=127.0.0.1 keeps it to this machine.
    host: env.KOA_HOST ?? env.KB_HOST ?? '0.0.0.0',
    tokens: parseTokens(env.KOA_TOKENS ?? env.KB_TOKENS),
    adminToken: env.KOA_ADMIN_TOKEN ?? env.KB_ADMIN_TOKEN ?? '',
    adminFrom: (env.KOA_ADMIN_FROM ?? env.KB_ADMIN_FROM) === 'any' ? 'any' : 'local',
    tlsCert: env.KOA_TLS_CERT ?? env.KB_TLS_CERT ?? '',
    tlsKey: env.KOA_TLS_KEY ?? env.KB_TLS_KEY ?? '',
    publicUrl: env.KOA_PUBLIC_URL ?? env.KB_PUBLIC_URL ?? '',
    mode: (env.KOA_MODE ?? env.KB_MODE) === 'vps' ? 'vps' : 'local',
    claudeBin: env.KOA_CLAUDE_BIN ?? env.KB_CLAUDE_BIN ?? 'claude',
    embedder: env.KOA_EMBEDDER ?? env.KB_EMBEDDER ?? 'hash',
    gitCommit: (env.KOA_GIT ?? env.KB_GIT) === '1',
  };
  const merged = { ...cfg, ...overrides };
  if (!!merged.tlsCert !== !!merged.tlsKey) throw new Error('KOA_TLS_CERT and KOA_TLS_KEY must be set together');
  return merged;
}
