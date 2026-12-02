export interface ChildChunk {
  heading: string;
  text: string;
}
export interface ParentChunk {
  heading: string;
  text: string;
  children: ChildChunk[];
}

export const PARENT_MAX = 6000;
export const CHILD_MAX = 1200;

const CODE_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'java', 'rs', 'rb', 'php', 'cs', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'scala', 'sh', 'sql']);
const DOC_EXT = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc']);
export const INDEXABLE_EXT = new Set([...CODE_EXT, ...DOC_EXT, 'json', 'yaml', 'yml', 'toml', 'html', 'htm']);

export const extOf = (p: string) => (p.includes('.') ? p.slice(p.lastIndexOf('.') + 1).toLowerCase() : '');

/** Split long text into <= max chars, preferring blank lines, then line breaks, then hard cuts. */
function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const para of text.split(/\n{2,}/)) {
    if (para.length > max) {
      push();
      let piece = '';
      for (const line of para.split('\n')) {
        if (line.length > max) {
          if (piece) out.push(piece.trim()), (piece = '');
          for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
        } else if (piece.length + line.length + 1 > max) {
          out.push(piece.trim());
          piece = line;
        } else piece += (piece ? '\n' : '') + line;
      }
      if (piece.trim()) out.push(piece.trim());
    } else if (cur.length + para.length + 2 > max) {
      push();
      cur = para;
    } else cur += (cur ? '\n\n' : '') + para;
  }
  push();
  return out;
}

function toParents(heading: string, text: string): ParentChunk[] {
  const pieces = text.length > PARENT_MAX ? splitText(text, PARENT_MAX) : [text.trim()];
  return pieces
    .filter(Boolean)
    .map((p, i) => ({
      heading: pieces.length > 1 ? `${heading} (${i + 1}/${pieces.length})` : heading,
      text: p,
      children: splitText(p, CHILD_MAX).map((c) => ({ heading, text: c })),
    }));
}

function chunkMarkdown(content: string): ParentChunk[] {
  const parents: ParentChunk[] = [];
  const stack: string[] = [];
  let heading = '';
  let buf: string[] = [];
  let fence = false;
  const flush = () => {
    const t = buf.join('\n').trim();
    if (t) parents.push(...toParents(heading || '(intro)', t));
    buf = [];
  };
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence ? /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (m) {
      flush();
      const level = m[1].length;
      stack.length = level - 1;
      stack[level - 1] = m[2];
      heading = stack.filter(Boolean).join(' › ');
      buf.push(line);
    } else buf.push(line);
  }
  flush();
  return parents;
}

// Heuristic symbol boundaries (a tree-sitter based chunker can replace this without changing callers).
const SYMBOL =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w+\s*=|enum\b|const\s+\w+\s*=\s*(?:async\s*)?(?:\(|function)|def\b|async\s+def\b|func\b|fn\b|pub\s+(?:async\s+)?fn\b|pub\s+struct\b|struct\b|impl\b|public\s|private\s|protected\s|module\b|package\b|CREATE\s)/i;

function chunkCode(content: string): ParentChunk[] {
  const parents: ParentChunk[] = [];
  let head = '(top)';
  let buf: string[] = [];
  let size = 0;
  const flush = () => {
    const t = buf.join('\n').trim();
    if (t) parents.push(...toParents(head, t));
    buf = [];
    size = 0;
  };
  for (const line of content.split(/\r?\n/)) {
    if (SYMBOL.test(line) && size >= 300) {
      flush();
      head = line.trim().slice(0, 100);
    } else if (SYMBOL.test(line) && buf.length === 0) head = line.trim().slice(0, 100);
    buf.push(line);
    size += line.length + 1;
  }
  flush();
  return parents;
}

export function chunkFile(path: string, content: string): ParentChunk[] {
  if (!content.trim()) return [];
  const ext = extOf(path);
  if (DOC_EXT.has(ext) || ext === 'html' || ext === 'htm' || ext === '') return chunkMarkdown(content);
  if (CODE_EXT.has(ext)) return chunkCode(content);
  // json/yaml/toml: treat as plain text blocks
  return toParents(path.split('/').pop() ?? path, content);
}
