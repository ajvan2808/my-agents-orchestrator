/** Deterministic secret filter applied to everything workers submit, before an LLM sees it or it is stored. */

const PATTERNS: { name: string; re: RegExp; fatal?: boolean }[] = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, fatal: true },
  { name: 'aws-access-key', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'github-token', re: /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  { name: 'anthropic-or-openai-key', re: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi },
  {
    // names like secret_key, AWS_SECRET_ACCESS_KEY, db_password, my-api-key = ...; deliberately broad: over-redacting is the safe failure
    name: 'assigned-secret',
    re: /\b[\w.-]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|token|private[_-]?key|credential)[\w.-]*\s*[:=]\s*["']?[^\s"']{6,}/gi,
  },
  { name: 'url-credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi },
];

export interface ScanResult {
  text: string;
  found: string[];
  /** True when the content should be dropped, not just redacted (e.g. a private key). */
  fatal: boolean;
}

export function redactSecrets(input: string): ScanResult {
  let text = input;
  const found: string[] = [];
  let fatal = false;
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    if (p.re.test(text)) {
      found.push(p.name);
      if (p.fatal) fatal = true;
      p.re.lastIndex = 0;
      text = text.replace(p.re, '[REDACTED]');
    }
  }
  return { text, found, fatal };
}
