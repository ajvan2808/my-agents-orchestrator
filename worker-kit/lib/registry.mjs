// The user's own list of project folders that use the orchestrator, kept in ~/.kb-worker/config.json (chmod 600).
// Only agent sessions started inside one of these folders (or below) get the kb MCP tools and call the orchestrator.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const configDir = () => process.env.KB_WORKER_HOME ?? path.join(os.homedir(), '.kb-worker');
export const configPath = () => path.join(configDir(), 'config.json');

export const emptyConfig = () => ({ version: 1, url: '', token: '', agents: 'auto', folders: [] });

export function loadConfig() {
  const f = configPath();
  if (!fs.existsSync(f)) return emptyConfig();
  try {
    return { ...emptyConfig(), ...JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch {
    throw new Error(`${f} is not valid JSON; fix or delete it`);
  }
}

export function saveConfig(cfg) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(configPath(), 0o600);
}

/**
 * Folders are identified by their real path, so ~/work/x and a symlink to it are the same entry. For a folder that no
 * longer exists, resolve the nearest existing ancestor (macOS: /var -> /private/var) so it still matches what was registered.
 */
export function canonical(dir) {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(canonical(parent), path.basename(abs));
  }
}

export const findFolder = (cfg, dir) => cfg.folders.find((f) => f.dir === canonical(dir));

export function upsertFolder(cfg, entry) {
  const i = cfg.folders.findIndex((f) => f.dir === entry.dir);
  if (i >= 0) cfg.folders[i] = { ...cfg.folders[i], ...entry };
  else cfg.folders.push(entry);
  cfg.folders.sort((a, b) => a.dir.localeCompare(b.dir));
}

export const dropFolder = (cfg, dir) => {
  cfg.folders = cfg.folders.filter((f) => f.dir !== dir);
};
