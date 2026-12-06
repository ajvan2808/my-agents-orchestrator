import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Worker } from './config';
import { type Profile, USAGE, guidelineOf, scopeOf } from './profile';
import type { AskResult, Service } from './service';

export function reuseText(t: NonNullable<AskResult['reuse']>): string {
  const ids = t.cards.join(', ');
  switch (t.reuse) {
    case 'exact': return `CÓ, câu hỏi trùng nguyên văn câu đã có (card ${ids}), không tốn LLM`;
    case 'similar': return `CÓ, khớp theo độ giống với card ${ids} (không qua router)`;
    case 'reused': return `CÓ, router xác nhận card ${ids} đã trả lời đúng ý; cách hỏi mới đã được ghi vào card`;
    case 'adapted': return `MỘT PHẦN, viết lại từ card ${ids} cho đúng câu hỏi (lưu thành card mới)`;
    case 'guided': return `KHÔNG trả thẳng: card ${ids} chỉ liên quan một phần nên chỉ làm gợi ý, đã tìm lại trong nguồn${t.reason ? ` (${t.reason})` : ''}`;
    default: return `KHÔNG, chưa có card nào phù hợp, đã tìm mới từ nguồn${t.router ? ` (router: ${t.router})` : ''}`;
  }
}

export function formatAsk(r: AskResult): string {
  if (r.status === 'pending') {
    return [`ĐANG XỬ LÝ (request_id=${r.request_id}).`, r.note ?? '', 'Gọi await_answer(request_id) để lấy kết quả.'].filter(Boolean).join('\n');
  }
  if (r.status === 'miss') {
    return [
      'KHÔNG CÓ câu trả lời trong kho tri thức và các nguồn hiện có.',
      r.note ?? '',
      'Bạn có thể tự tìm hiểu rồi nộp kết quả bằng publish_result để lần sau có sẵn.',
      `request_id=${r.request_id}`,
    ].filter(Boolean).join('\n');
  }
  const src = (r.sources ?? []).map((s) => s.url ?? (s.path ? `${s.source_id ? s.source_id + ':' : ''}${s.path}` : '')).filter(Boolean);
  const unverified = r.origin === 'model_knowledge' || r.origin === 'worker_probe' || r.origin === 'web';
  return [
    `[${r.tier} · confidence ${r.confidence} · ${r.freshness}${r.freshness === 'stale' ? ' (có thể đã cũ, kiểm chứng nếu quan trọng; đang được làm mới nền)' : ''}] card=${r.card_id ?? '-'} origin=${r.origin}`,
    r.reuse ? `Tái sử dụng: ${reuseText(r.reuse)}` : '',
    r.reuse?.partial ? `LƯU Ý: câu trả lời CHƯA ĐỦ (tìm trong nguồn chỉ ra một phần). Còn thiếu: ${r.reuse.missing ?? 'chưa rõ'}. Dùng phần đã có, tự tìm phần còn lại, rồi nộp kết quả đầy đủ bằng publish_result.` : '',
    unverified ? 'LƯU Ý: thông tin CHƯA ĐƯỢC KIỂM CHỨNG từ nguồn chính thức.' : '',
    '',
    r.answer ?? '',
    '',
    src.length ? `Nguồn: ${src.join(' ; ')}` : 'Nguồn: (không có)',
    r.card_id ? `Cần chi tiết hơn: expand(card_id="${r.card_id}", level=1|2|3). request_id=${r.request_id}` : `request_id=${r.request_id}`,
  ].filter((l, i) => l !== '' || i > 1).join('\n');
}

/**
 * boundProject: set when the client connected to /mcp?project=<name>. The connection then only sees that project's
 * knowledge (plus shared) and everything it writes belongs to that project, whatever the tool arguments say.
 */
export function buildMcp(svc: Service, worker: Worker, boundProject?: string, profile: Profile | null = null): McpServer {
  // `instructions` travels in the MCP handshake: Claude Code adds it to the system prompt, other clients show it to the model too,
  // so the scope guideline reaches every agent without any file being installed and changes take effect on the next connection.
  const s = new McpServer({ name: 'koa', version: '0.2.0' }, profile ? { instructions: `${guidelineOf(profile)}\n\n${USAGE}` } : undefined);
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const priv = boundProject && boundProject !== 'shared' ? boundProject : undefined;
  const who: Worker = boundProject ? { name: worker.name, projects: priv ? [priv] : [] } : worker;
  const pick = (arg?: string) => (boundProject ? priv : arg);
  const scope = profile
    ? `Kho tri thức của ${scopeOf(profile)}. Chỉ dùng khi câu hỏi hoặc việc thuộc dự án này; KHÔNG dùng cho câu hỏi chung hoặc dự án khác.`
    : boundProject
      ? `Kho tri thức của DỰ ÁN "${boundProject}". Chỉ dùng cho câu hỏi thuộc dự án này (kiến trúc, quy ước, API/tài liệu nội bộ, quyết định, lịch sử). KHÔNG dùng cho câu hỏi chung không liên quan tới dự án.`
      : 'Kho tri thức dùng chung của team. Chỉ dùng cho câu hỏi về tri thức nội bộ (kiến trúc, quy ước, tài liệu nội bộ, quyết định). KHÔNG dùng cho câu hỏi lập trình chung không liên quan.';

  s.registerTool(
    'ask',
    {
      description:
        `${scope} Hỏi TRƯỚC khi tự tra cứu. Orchestrator trả lời từ tri thức nội bộ, repo/tài liệu đã nạp, hoặc hỏi đồng nghiệp, và lưu lại cho lần sau. ` +
        'Mỗi lần chỉ hỏi MỘT câu rõ ràng, tự đủ ngữ cảnh. Có thể mất vài chục giây nếu phải research mới.',
      inputSchema: {
        question: z.string().min(3).describe('Một câu hỏi rõ ràng, tự đủ ngữ cảnh'),
        max_tokens: z.number().int().min(50).max(4000).optional().describe('Trần độ dài đáp án (mặc định 400)'),
        depth: z.number().int().min(0).max(2).optional().describe('0=ngắn, 1=brief, 2=chi tiết (mặc định 0)'),
        project: z.string().optional().describe('Project của bạn nếu câu hỏi thuộc phạm vi riêng (mặc định shared)'),
      },
    },
    async (args) => text(formatAsk(await svc.ask({ ...args, project: pick(args.project) }, who))),
  );

  s.registerTool(
    'await_answer',
    {
      description: 'Lấy kết quả của một ask đã trả về "ĐANG XỬ LÝ".',
      inputSchema: {
        request_id: z.number().int(),
        depth: z.number().int().min(0).max(2).optional(),
        wait_seconds: z.number().int().min(0).max(25).optional().describe('Chờ tối đa bấy nhiêu giây nếu chưa xong'),
      },
    },
    async ({ request_id, depth, wait_seconds }) =>
      text(formatAsk(await svc.awaitAnswer(request_id, who, { depth, wait_ms: (wait_seconds ?? 0) * 1000 }))),
  );

  s.registerTool(
    'expand',
    {
      description: 'Lấy chi tiết hơn của một card đã trả về từ ask.',
      inputSchema: {
        card_id: z.string(),
        level: z.number().int().min(1).max(3).describe('1=brief, 2=chi tiết, 3=nguồn gốc'),
      },
    },
    async ({ card_id, level }) => {
      const r = svc.expand(card_id, level, who);
      return text(r.found ? r.text : `Không tìm thấy card ${card_id} (hoặc không có quyền).`);
    },
  );

  s.registerTool(
    'publish_result',
    {
      description: `Nộp kết luận đã kiểm chứng sau khi xong một việc thuộc phạm vi ${boundProject ? `dự án "${boundProject}"` : 'tri thức nội bộ của team'} và có giá trị tái sử dụng. KHÔNG nộp secret/dữ liệu nhạy cảm.`,
      inputSchema: {
        question: z.string().min(3).describe('Câu hỏi/chủ đề mà kết luận này trả lời'),
        result: z.string().min(3).describe('Kết luận ngắn gọn, đủ ý'),
        sources: z.array(z.string()).optional().describe('URL hoặc đường dẫn nguồn'),
        project: z.string().optional().describe('Chỉ dùng project bạn có quyền; mặc định shared'),
      },
    },
    async (args) => {
      const { id, project } = svc.publishResult({ ...args, project: pick(args.project) }, who);
      return text(`Đã nhận (inbox id ${id}, project ${project}). Sẽ được xử lý và thêm vào kho.`);
    },
  );

  s.registerTool(
    'feedback',
    {
      description: 'Báo câu trả lời từ ask có hữu ích hay không để cải thiện kho.',
      inputSchema: {
        request_id: z.number().int().optional(),
        card_id: z.string().optional(),
        useful: z.boolean(),
        note: z.string().optional(),
      },
    },
    async (args) => {
      svc.feedback(args, who);
      return text('Cảm ơn, đã ghi nhận.');
    },
  );

  return s;
}
