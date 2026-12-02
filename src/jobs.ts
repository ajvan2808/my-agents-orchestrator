import { curateInbox, inboxFiles } from './curate';
import type { Kb } from './kb';
import { sweepProbes } from './probes';
import { syncDue } from './sources';

/** Background timers: probe expiry, source refresh, inbox curation. Returns a stop function. */
export function startJobs(kb: Kb, log: (m: string) => void = console.log): () => void {
  let lastCurate = Date.now();
  const guard = (name: string, fn: () => Promise<void> | void) => async () => {
    try {
      await fn();
    } catch (e) {
      log(`[job ${name}] ${e instanceof Error ? e.message : e}`);
    }
  };

  const timers = [
    setInterval(guard('probes', () => void sweepProbes(kb)), 10_000),
    setInterval(
      guard('sources', async () => {
        const done = await syncDue(kb);
        if (done.length) log(`[job sources] synced ${done.join(', ')}`);
      }),
      60_000,
    ),
    setInterval(
      guard('curate', async () => {
        const every = kb.settings.get('curate_interval_min') * 60_000;
        if (every <= 0 || Date.now() - lastCurate < every || inboxFiles(kb).length === 0) return;
        lastCurate = Date.now();
        const s = await curateInbox(kb);
        log(`[job curate] ${JSON.stringify(s)}`);
      }),
      30_000,
    ),
  ];
  for (const t of timers) t.unref();
  return () => timers.forEach(clearInterval);
}
