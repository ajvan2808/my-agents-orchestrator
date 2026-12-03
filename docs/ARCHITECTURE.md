# Agent Orchestrator – Kiến trúc (khớp với bản đã hiện thực)

> Cập nhật 2026-12-03 (router, agent tìm, upload tài liệu). Bản cũ (hook `get_context`, relay/Tailscale, Postgres) đã bỏ. Sơ đồ HTML trong `docs/*.html` là thiết kế ban đầu, chưa cập nhật. Cài đặt: `README.md`, `docs/SETUP.md`, `docs/DEPLOY.md`.

## 1. Vai trò
Một **orchestrator = bộ não tri thức của MỘT dự án**. Worker (Claude Code, Codex, Antigravity/`agy`) hỏi nó thay vì tự research, để giảm token và tránh research trùng.

**Làm:** trả lời câu hỏi từ kho; nhận kết quả worker nộp và curate thành card; tái sử dụng kết quả.
**Không làm:** phân rã/giao task; theo dõi ai đang làm gì; điều khiển worker. Không dựng LLM riêng: dùng Claude Code CLI headless (`claude -p`).

## 2. Thành phần
**Máy trung tâm (Gateway, Node ≥22.13, TypeScript)**
- HTTP: `/mcp` (MCP Streamable HTTP, stateless), `/profile`, `/probe/*` (token của worker); `/admin/*` và dashboard (token admin, **chỉ từ loopback**, `KB_ADMIN_FROM=local`).
- Lắng nghe `0.0.0.0:8787`, công bố trực tiếp `http://<IP>:8787/mcp` (không relay/ngrok). **Token là cổng duy nhất**; TLS tuỳ chọn (`KB_TLS_CERT/KEY`).
- **Tài liệu tải lên** qua tab "Tài liệu" (`PUT /admin/api/uploads`, mọi loại file ≤ 100 MB): lưu trong `KB_DATA/uploads/<project>/`, trích văn bản (docx/pptx/xlsx/odt bằng `unzip`, pdf bằng `pdftotext`, zip giải nén), lập chỉ mục để tìm ngay, rồi agent đọc và ghi card (`src/uploads.ts`).
- Kho: card markdown (frontmatter, L0–L3, supersede) là nguồn sự thật; SQLite FTS5 (`node:sqlite`) là index dựng lại được; hash embedder (lexical) cho vector.
- Hàng đợi LLM (circuit breaker, giới hạn đồng thời), single-flight, negative cache.
- **Hồ sơ dự án** (`meta.profile`: tên, mô tả, dùng khi / không dùng khi), sửa ở tab Project của dashboard.

**Máy worker (`worker-kit/`)**
- `kb.mjs init/add/list/doctor/sync/remove`: người dùng đăng ký **thư mục dự án**; chỉ phiên agent chạy trong thư mục đó mới thấy MCP. Cấu hình ở `~/.kb-worker/config.json` (chmod 600).
- `probe-responder.mjs`: agent trên laptop trả lời probe S3 (long-poll, outbound).

## 3. Luồng hỏi (ladder)
**Router (mặc định, `router_enabled`):** một lần gọi LLM nhẹ (không công cụ, ~2.4k token) đọc câu hỏi và danh sách gọn các card đang có, rồi quyết định theo ý nghĩa: `direct` (một card đủ trả lời: trả card đó và ghi cách hỏi mới vào card, nên lần sau cùng cách hỏi là T0), `compose` (viết lại từ một hoặc nhiều card cho đúng câu hỏi, lưu thành card mới), `partial` (card liên quan làm gợi ý cho agent) hoặc `none`. Đo: câu diễn đạt lại 18.3k xuống 2.4k token orchestrator, đúng 5/5 (xem `docs/benchmark.html`).
**Tìm kiếm do agent làm (`agent_search`), khi router không trả lời được:** chỉ câu hỏi trùng chính xác (T0) trả thẳng từ cache. Mọi câu khác chạy một agent `claude -p` có công cụ Read/Grep/Glob, tự đọc card và nguồn (repo/tài liệu), trả lời kèm trích dẫn file thật; trích dẫn sai nguyên văn hoặc nằm ngoài thư mục cho phép bị bỏ. FTS5/vector chỉ gợi ý điểm bắt đầu. Bật `t1_direct` để quay lại trả thẳng theo độ giống (rẻ hơn, kém chính xác); `agent_search=false` về luồng cũ. Agent chỉ chạy khi worker xem được mọi dự án có trong kho. Chi phí đo: kho nhỏ ~13–29k token mỗi lần agent tìm; kho ~6.800 file (pilot) 40k–310k. Router ~2.4k.
Luồng cũ (khi tắt agent):
`ask` → T0 cache → T1 truy xuất lai không LLM → **S1** card nội bộ → **S2** RAG repo/tài liệu/web (cấu hình ở dashboard, trích dẫn có kiểm chứng, vô hiệu theo hash file, stale-while-revalidate) → **S3** hỏi worker khác qua probe (ngân sách giới hạn, trả `pending` + `await_answer`) → **S4** kiến thức model. Kết quả S2/S3/S4 thành card cho lần sau.
**Nộp kết quả:** `publish_result` → inbox → curate (LLM quyết định, code ghi; lọc secret) → card.

Tool MCP: `ask`, `await_answer`, `expand`, `publish_result`, …

## 3b. Kiến thức vào kho theo hai đường (cố ý đơn giản)
1. **Quản trị tải tài liệu lên** → agent đọc → card có trích dẫn kiểm chứng + chỉ mục tìm kiếm. Nguồn lớn (repo, thư mục, website) vẫn khai báo ở tab Sources.
2. **Worker nộp kết quả** (`publish_result`) → inbox → curate theo lô → card.
Không có cơ chế riêng để theo dõi độ mới/mâu thuẫn giữa các nguồn: card dẫn từ file nào thì file đổi hash sẽ bị đánh dấu cũ và được làm mới; ngoài ra quản trị sửa/xoá card hoặc tài liệu trên dashboard.

## 4. Cách worker biết khi nào dùng kho (thay đổi chính)
Chỉ hỏi khi việc thuộc dự án; thư mục đang chạy đã cho agent biết nó ở dự án nào.
| Kênh | Nội dung | Ai nhận |
|---|---|---|
| MCP `instructions` + mô tả tool `ask` | hồ sơ dự án, gửi ở mỗi lần kết nối (đổi hồ sơ là có hiệu lực ngay) | mọi agent, nhưng chỉ Claude hành động theo |
| `.agents/rules/kb.md` (`trigger: always_on`, cá nhân, giấu khỏi git) | quy tắc từ hồ sơ | **agy** (bắt buộc: chỉ MCP thì agy không gọi kb) |
| Skill `kb-research` + khối quy tắc `CLAUDE.local.md`/`AGENTS.md` | như trên | chỉ khi `--with-rules` (`--share` để commit chung) |

**Chế độ mặc định ("lean")**: chỉ cài kết nối MCP + quyền gọi tool (+ file quy tắc agy). Không sửa file của team. Đã đo: Claude 4/4 đúng; agy cần file quy tắc (2/2 sau khi thêm); Codex chưa đo.

## 5. Cài đặt theo thư mục
- Claude: `claude mcp add --scope local` + `.claude/settings.local.json`.
- Codex: `.codex/config.toml` (chỉ đọc ở dự án đã trust; token qua env `KB_TOKEN`).
- agy: `.agents/mcp_config.json` (chmod 600) + quyền `mcp(kb/*)` ở `~/.gemini/antigravity-cli/settings.json` + file quy tắc ở trên.
- File cá nhân (chứa token) giấu qua `.git/info/exclude`; backup `.bak` một lần; cài lại không nhân đôi; `--uninstall`/`kb remove` dọn sạch.

## 6. Mạng
Chỉ máy orchestrator có thể bị proxy công ty chặn đường ra (api.anthropic.com); worker không bị. VPN để sau, chỉ cài ở orchestrator. Worker gọi thẳng `http://<IP>:8787/mcp` kèm token; dashboard không truy cập được từ xa kể cả khi cổng mở. Chi tiết: `docs/DEPLOY.md`.

## 7. Chi phí & rủi ro
Orchestrator chạy CLI tối giản (~8k token/lần), trần ngày mặc định 20000 token cho responder. Kết quả pilot (Sonnet, 8 task): token −27% so với worker tự làm nhưng USD ngang nhau; câu không có đáp án đắt; nguồn mâu thuẫn nhau thì hệ thống không biết bên nào đúng; worker ít tự `publish_result` (xem `docs/benchmark.html`). Rủi ro đã biết: **agy có một lần dùng 270.633 token cho một prompt (chưa rõ nguyên nhân)**; agy không theo `instructions` MCP; Codex lean chưa kiểm; hash embedder chỉ khớp từ vựng; lộ token = lộ kho của dự án đó.
