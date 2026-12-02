# Agent Orchestrator – Knowledge Brain Architecture

> Bản đầy đủ kèm sơ đồ: `docs/architecture.html`. File này là bản tóm tắt.

## 1. Vai trò Orchestrator
Mỗi người vận hành 1 agent worker trên laptop và tự giao việc cho nó. Orchestrator là **một agent Claude chạy trên máy trung tâm** (Claude Agent SDK / Claude Code headless), có quyền truy cập trực tiếp dữ liệu tri thức của hệ thống. Không tự dựng pipeline LLM riêng.

**Làm:** (1) cấp context chuẩn cho worker theo prompt, (2) nhận biết prompt trùng với việc/kết quả đã có trong kho (`NEW | REUSE | SIMILAR`, chỉ khuyến nghị), (3) curate kết quả worker nộp lên (khử trùng, tóm tắt, liên kết, supersede, digest).

**Không làm:** phân rã/giao task; theo dõi ai đang làm gì (không activity board, không presence); điều khiển worker; tự xây composer/judge/embedding service.

**Mục tiêu chính:** giảm token worker tiêu tốn khi research. Research giao tập trung cho orchestrator (làm một lần, lưu thành card nén); worker gọi `ask(question, max_tokens, depth)` / `expand(card, level)` và không tự research. Thiết kế lưu trữ KB tối ưu chi phí/tốc độ: xem `docs/knowledge-base.html` (cascade T0 cache → T1 hybrid retrieval không LLM → T2 tổng hợp model rẻ → T3 research mới; card đa độ phân giải L0–L3; SQLite FTS5+vec làm index, markdown/git làm nguồn sự thật, nguồn thô nén zstd).

**Thứ tự ưu tiên nguồn research** (đi lần lượt, đủ thì dừng): **S1** dữ liệu nội bộ (card từ công việc worker trước + dữ liệu nội bộ nạp sẵn) → **S2** nguồn tri thức repo/tài liệu/website (mirror cục bộ + chunk index, card tạo lười, vô hiệu hoá theo commit/hash) → **S3** hỏi ngược worker (probe qua long-poll outbound, định tuyến theo lịch sử đóng góp, có hạn chót + ngân sách, không chặn `ask()`). Kết quả S2/S3 đều thành card nội bộ cho lần sau. Chi tiết ở mục 2b của `docs/knowledge-base.html`. **RAG (mục 2c):** hybrid BM25+vector trên chunk cha–con (tree-sitter cho code, heading cho tài liệu), embedding đa ngữ nhỏ chạy CPU, rerank có điều kiện, tổng hợp bằng model rẻ + bắt buộc trích dẫn có kiểm tra, rồi ghi card. **S4** (kiến thức nền/web, confidence thấp, bật mặc định, không hiển thị trần ngân sách) là phương án cuối, cấu hình được. Nguồn S2, ngân sách S3/S4, TTL, ACL đều cấu hình qua Dashboard.

## 2. Thành phần
- **Laptop**: Worker agent (Claude Code…) + hook `UserPromptSubmit` gọi `get_context`, hook `Stop` gọi `publish_result`, MCP client `search_knowledge`. Kết nối outbound qua Tailscale, không daemon heartbeat.
- **Central**: Gateway (auth, ACL, API/MCP, hàng đợi, ghi inbox) → Orchestrator Agent (Claude; tool: Read/Grep/Glob/query index/Write vào kho).
- **Kho tri thức** (agent đọc trực tiếp): markdown trong git (`wiki/` digest, `findings/`, `prompts/`, `INDEX.md`), Inbox, search index (Postgres FTS/pgvector, dựng lại được), Object store cho artifact.

## 3. Luồng
**A. Trước khi làm:** hook → `get_context(prompt)` → agent đọc INDEX/digest → grep/query prompts+findings → đọc file liên quan → verdict → soạn context pack (tóm tắt + trích dẫn + đường dẫn). Worker/user có thể override.
**B. Sau khi làm:** `publish_result` → Inbox → agent curate bất đồng bộ (khử trùng, frontmatter, supersede, cập nhật digest, commit git).

## 4. API worker
`get_context(prompt)`, `search_knowledge(query,k)`, `get_artifact(id)`, `publish_result(prompt,result,artifacts?)`, `override_verdict(request_id,reason)`.

## 5. Kho
`knowledge/INDEX.md`, `wiki/<project>/<topic>.md`, `findings/<id>.md` (frontmatter: topic, sources, created, confidence, ttl, supersedes, artifacts), `prompts/<date>/<id>.md`, `inbox/`. Quy mô lớn xử lý bằng cấu trúc thư mục + INDEX + digest phân cấp + index tìm kiếm, agent đi từ tổng quan xuống chi tiết.

## 6. Lộ trình
0. Cấu trúc kho + schema + Tailscale + compose
1. Gateway + orchestrator agent `get_context` + worker-kit hook
2. `publish_result` → inbox → curate
3. Verdict REUSE/SIMILAR + prompt log + override
4. Search index, digest/INDEX phân cấp, stale
5. Dashboard, ACL, observability, backup

## 7. Rủi ro
Độ trễ mỗi prompt (index, cache, timeout) · agent đọc sót (trích dẫn path, log) · tri thức kém chất lượng (confidence/TTL/git rollback) · chi phí token (search trước, curate theo lô) · rò thông tin (ACL, quyền hạn chế, lọc secret) · SPOF (worker vẫn chạy khi không có context).

## 7b. Mạng & runtime
- **Bối cảnh:** chỉ máy Orchestrator nằm sau proxy công ty; worker không bị chặn. VPN (để sau) chỉ cài trên máy Orchestrator, không cài trên worker.
- **Hai hướng bị ảnh hưởng:** egress (Claude CLI → api.anthropic.com, web/git nguồn S2/S4) và ingress (worker → Gateway).
- **Topology đề xuất:** relay công khai (VPS nhỏ: reverse proxy + TLS + token + rate limit); máy Orchestrator nối RA relay bằng WireGuard/Tailscale; worker gọi HTTPS tới relay, không cài gì. Phương án khác: Tailscale Funnel, tunnel đi ra (Cloudflare Tunnel), hoặc IT allowlist/mở đường chính thức (sạch nhất). Giao thức không đổi giữa các phương án.
- **Giao thức:** `ask/expand/publish_result` là HTTPS POST; kênh probe dùng WebSocket/SSE (worker không bị chặn), long-poll là đường lùi. Auth bằng bearer token mỗi worker.
- **Lưu ý:** dùng VPN để đi vòng proxy công ty có thể vi phạm chính sách bảo mật; cần báo IT trước.
- **Orchestrator chạy bằng Claude Code CLI headless** (`claude -p`, `cwd` = kho tri thức, `--allowedTools`, `--max-turns`, `--output-format json`). Xác thực là cấu hình (đăng nhập máy hoặc `ANTHROPIC_API_KEY`), đổi không cần sửa mã; cần tự kiểm tra điều khoản khi nhiều người dùng chung. Gateway có hàng đợi giới hạn đồng thời (1–2 tiến trình), curate theo lô, xử lý lỗi hết hạn mức (trả `pending`, T0/T1 vẫn chạy).
- Chi tiết: mục 11b của `docs/architecture.html`.

## 8. Câu hỏi mở
1. Số worker? 2. Chỉ Claude Code hay đa dạng? 3. Loại tri thức chính? 4. Báo trùng: chặn cứng hay khuyến nghị? 5. Nguồn context sẵn (Notion/Confluence/repo)? 6. Kho thuần file/git hay cần Postgres index ngay? 7. Cấu hình máy trung tâm, Tailscale, API Claude?
