// The orchestrator holds ONE project and publishes a profile of it (what it covers, when workers should / should not use it).
// koa.mjs fetches it so every worker's skill and rules say the same thing, without anyone typing a --topic.

/** Returns { profile, configured, error }. `profile` is null when the project has no profile yet or the gateway is unreachable. */
export async function fetchProfile(mcpUrl, token, { timeoutMs = 6000 } = {}) {
  if (!mcpUrl || !token) return { profile: null, configured: false, error: 'no url/token' };
  try {
    const u = new URL(mcpUrl);
    u.search = '';
    u.pathname = `${u.pathname.replace(/\/mcp\/?$/, '')}/profile`;
    const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { profile: null, configured: false, error: r.status === 401 ? 'token không hợp lệ (401)' : `HTTP ${r.status}` };
    const j = await r.json();
    if (!j.configured) return { profile: null, configured: false, error: null };
    return {
      configured: true,
      error: null,
      profile: { name: j.name, description: j.description ?? '', useWhen: j.use_when ?? [], dontUseWhen: j.dont_use_when ?? [], updated: j.updated },
    };
  } catch (e) {
    return { profile: null, configured: false, error: e.cause?.code ?? e.message };
  }
}
