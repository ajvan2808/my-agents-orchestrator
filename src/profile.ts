import { getMeta, setMeta } from './db';
import type { Kb } from './kb';

/**
 * One orchestrator holds the knowledge of exactly ONE project. The profile says what that project is and, just as important,
 * what is NOT part of it, so worker agents only talk to the orchestrator for work that belongs to it.
 * It is the single source of truth for every guideline workers see: the MCP server instructions, the tool descriptions, and the
 * skill/rules files that worker-kit generates.
 */
export interface Profile {
  name: string;
  description: string;
  useWhen: string[];
  dontUseWhen: string[];
  updated: string;
}

const LIMITS = { name: 60, description: 600, item: 200, items: 12 };
const KEY = 'profile';

const clean = (v: unknown, max: number, what: string): string => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error(`${what} must be a string`);
  const t = v.replace(/\s+/g, ' ').trim();
  if (t.length > max) throw new Error(`${what} is too long (max ${max} characters)`);
  return t;
};

const list = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${what} must be a list`);
  const items = v.map((x) => clean(x, LIMITS.item, `${what} item`)).filter(Boolean);
  if (items.length > LIMITS.items) throw new Error(`${what} has too many items (max ${LIMITS.items})`);
  return [...new Set(items)];
};

export function parseProfile(input: Record<string, unknown>): Omit<Profile, 'updated'> {
  const name = clean(input.name, LIMITS.name, 'name');
  if (!name) throw new Error('name is required');
  return {
    name,
    description: clean(input.description, LIMITS.description, 'description'),
    useWhen: list(input.use_when ?? input.useWhen, 'use_when'),
    dontUseWhen: list(input.dont_use_when ?? input.dontUseWhen, 'dont_use_when'),
  };
}

export function getProfile(kb: Kb): Profile | null {
  const raw = getMeta(kb.db, KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Profile;
  } catch {
    return null;
  }
}

export function setProfile(kb: Kb, input: Record<string, unknown>): Profile {
  const p: Profile = { ...parseProfile(input), updated: new Date().toISOString() };
  setMeta(kb.db, KEY, JSON.stringify(p));
  return p;
}

export function clearProfile(kb: Kb): void {
  kb.db.prepare('DELETE FROM meta WHERE k = ?').run(KEY);
}

/** One-line scope, e.g. for a tool description. */
export const scopeOf = (p: Profile): string => `dự án "${p.name}"${p.description ? `: ${p.description}` : ''}`;

const bullets = (xs: string[]) => xs.map((x) => `- ${x}`).join('\n');

/** The guideline shown to worker agents (MCP server instructions, dashboard preview). */
export function guidelineOf(p: Profile): string {
  const lines = [`Kho tri thức của DỰ ÁN "${p.name}".`];
  if (p.description) lines.push(p.description);
  lines.push('', p.useWhen.length ? 'Chỉ dùng kho này (tool `ask`) khi việc bạn đang làm THUỘC dự án này, ví dụ:' : 'Chỉ dùng kho này (tool `ask`) khi câu hỏi hoặc việc bạn đang làm THUỘC dự án này.');
  if (p.useWhen.length) lines.push(bullets(p.useWhen));
  lines.push('', 'KHÔNG dùng kho này khi:');
  if (p.dontUseWhen.length) lines.push(bullets(p.dontUseWhen));
  lines.push('- câu hỏi chung không gắn với dự án (cú pháp ngôn ngữ, thư viện công khai, việc vặt, trò chuyện);', '- việc thuộc dự án hoặc repo khác.');
  lines.push('', 'Không chắc có thuộc dự án hay không: cứ làm bình thường, đừng gọi kho.');
  return lines.join('\n');
}

/** How to use the tools once a task is in scope. Appended to the MCP instructions. */
export const USAGE =
  'Khi việc thuộc phạm vi: gọi `ask` TRƯỚC khi tự tra cứu; nếu kết quả là "ĐANG XỬ LÝ" thì làm việc khác rồi gọi `await_answer`; ' +
  'đọc kỹ nhãn độ tin cậy; xong việc có kết luận đã kiểm chứng thì `publish_result`. Không bao giờ nộp secret hoặc dữ liệu nhạy cảm.';

/** What GET /profile and the admin API return. */
export function profileDto(p: Profile | null) {
  if (!p) return { configured: false };
  return { configured: true, name: p.name, description: p.description, use_when: p.useWhen, dont_use_when: p.dontUseWhen, updated: p.updated, guideline: guidelineOf(p) };
}
