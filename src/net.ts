import { ProxyAgent, fetch as undiciFetch } from 'undici';

type FetchInit = NonNullable<Parameters<typeof undiciFetch>[1]>;
let agent: { url: string; dispatcher: ProxyAgent } | null = null;

function proxyFor(url: URL, env: NodeJS.ProcessEnv): string | null {
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const host = url.hostname;
  for (const n of noProxy) {
    if (n === '*') return null;
    const bare = n.replace(/^\./, '');
    if (host === bare || host.endsWith(`.${bare}`)) return null;
  }
  const p =
    url.protocol === 'https:'
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);
  return p || null;
}

/**
 * fetch() that honours HTTPS_PROXY / HTTP_PROXY / NO_PROXY.
 * The orchestrator machine may sit behind a corporate proxy; Node's built-in fetch ignores those variables.
 */
export async function httpFetch(url: string, init: FetchInit = {}, env: NodeJS.ProcessEnv = process.env) {
  const proxy = proxyFor(new URL(url), env);
  if (!proxy) return undiciFetch(url, init);
  if (!agent || agent.url !== proxy) agent = { url: proxy, dispatcher: new ProxyAgent(proxy) };
  return undiciFetch(url, { ...init, dispatcher: agent.dispatcher });
}

/** Rough HTML → markdown for documentation pages. Deliberately simple (no JS rendering). */
export function htmlToMarkdown(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, '');
  const main = /<(main|article)[^>]*>([\s\S]*?)<\/\1>/i.exec(s);
  if (main) s = main[2];
  s = s
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, c: string) => '\n```\n' + c.replace(/<[^>]+>/g, '') + '\n```\n')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, l: string, c: string) => `\n${'#'.repeat(Number(l))} ${c.replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/tr|\/ul|\/ol|\/table)[^>]*>/gi, '\n')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<a [^>]*>([\s\S]*?)<\/a>/gi, '$1')
    .replace(/<[^>]+>/g, '');
  s = s
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text: s };
}

export function extractLinks(html: string, base: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)(?:#[^"']*)?["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.toString());
    } catch {
      /* ignore bad href */
    }
  }
  return [...out];
}

/** '*' = any chars except '/', '**' = anything. */
export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${esc}$`);
}
