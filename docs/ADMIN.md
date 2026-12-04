# Hướng dẫn cho quản trị

Dành cho người chạy máy trung tâm (Orchestrator). Người dùng worker xem [`README.md`](../README.md).

- Cài đặt chi tiết, cấu hình, vận hành, sự cố, bảo mật: [`SETUP.md`](SETUP.md) (Phần A: Orchestrator; Phần B: worker)
- Mạng, domain, HTTPS, relay: [`DEPLOY.md`](DEPLOY.md)
- Kiến trúc: [`ARCHITECTURE.md`](ARCHITECTURE.md) · sơ đồ: [`architecture.html`](architecture.html) · kho tri thức: [`knowledge-base.html`](knowledge-base.html) · kết quả đo: [`benchmark.html`](benchmark.html)

Việc quản trị cần làm, theo thứ tự: dựng gateway → khai báo hồ sơ dự án → thêm tài liệu/nguồn tri thức → tạo token cho từng worker rồi gửi riêng **URL + token**.

## 1. Dựng Orchestrator

Yêu cầu: Node ≥ 22.13, `claude` CLI đã đăng nhập (hoặc `ANTHROPIC_API_KEY`), `git` nếu dùng nguồn git.

```bash
npm install
npm test                                       # LLM giả nên không tốn token
KB_ADMIN_TOKEN=<chuỗi-ngẫu-nhiên> npm run dev  # gateway: http://127.0.0.1:8787 (dashboard: /dashboard, MCP: /mcp)
```

1. Mở `/dashboard`, nhập `KB_ADMIN_TOKEN`. **Tab Project: khai báo hồ sơ dự án** (tên, mô tả, "dùng kho khi…", "KHÔNG dùng kho khi…"). Đây là phần quyết định agent có dùng kho đúng chỗ hay không.
2. **Workers → tạo token** cho từng người, điền ô "Projects" là các project họ được dùng (token chỉ kết nối được tới project đã cấp). Trang hiện sẵn các lệnh `kb.mjs`; gửi riêng cho người đó cùng URL, tên project và phạm vi.
3. **Tài liệu → tải lên** tài liệu của dự án (mọi loại file: md, pdf, docx, xlsx, code, ảnh, zip). Orchestrator đọc rồi lưu thành tri thức. Đây là cách nhanh nhất để kho có kiến thức đúng và mới.
3b. (Tuỳ chọn) **Sources** → thêm repo/thư mục/website làm nguồn tri thức, bấm Sync.
4. Kiểm tra: `npm run ask -- "Orchestrator chạy bằng gì?"`.

Gateway nghe mọi giao diện ngay từ đầu và **chỉ cần token worker đúng là gọi được** (không có cấu hình mạng nào khác). Địa chỉ cho worker hiện ở log khởi động và dashboard (tab Workers), ví dụ `http://192.168.1.6:8787/mcp`. Dashboard/admin API chỉ vào được trực tiếp từ chính máy chủ. Tuỳ chọn: `KB_HOST=127.0.0.1` (chỉ máy này), `KB_TLS_CERT`/`KB_TLS_KEY` (HTTPS). Chi tiết: `DEPLOY.md`. Chạy lâu dài (systemd/launchd), biến môi trường, sao lưu, xử lý sự cố: `SETUP.md` Phần A và D.

Lệnh: `serve`, `reindex`, `ask "<q>" [projects]`, `curate`, `sync <source>`, `worker-add <name> [projects]`, `npm run netcheck`.

## 2. Hệ thống hoạt động thế nào

```
worker ──ask()──▶ Gateway ─┬─ T0: trùng nguyên văn câu đã biết ─▶ trả ngay (0 token)
                           └─ còn lại ─▶ Orchestrator (claude -p)
                                      Router (1 lần gọi LLM nhẹ): câu này đã có card chưa? (theo ý nghĩa)
                                        direct  → trả card, ghi cách hỏi mới vào card (lần sau là T0)
                                        compose → viết lại từ các card cho đúng câu hỏi, lưu card mới
                                        partial/none → agent tự đọc & grep card + nguồn (repo/tài liệu) → card mới
                                      → S3 hỏi ngược worker → S4 kiến thức nền/web (khi bật)
Kiến thức vào kho theo đúng hai đường:
  (1) quản trị tải tài liệu lên dashboard (tab "Tài liệu", mọi loại file) ──agent đọc──▶ card + chỉ mục tìm kiếm
  (2) worker ──publish_result()──▶ inbox ──curate (lọc secret, LLM quyết create/merge/discard)──▶ card
```

- **Kho card** (markdown, nguồn sự thật) + index SQLite (FTS5 + vector) dựng lại được; card nhiều mức L0–L3, supersede thay vì sửa đè.
- **`ask`**: T0 (trùng nguyên văn) không dùng LLM. Còn lại qua **router** (một lần gọi LLM nhẹ, không công cụ, so khớp câu hỏi với các card theo ý nghĩa) rồi **agent tìm** (Read/Grep/Glob trên card và nguồn, trích dẫn file thật, kiểm chứng nguyên văn). Tắt bằng `router_enabled=false` / `agent_search=false` (về luồng BM25+vector cũ, rẻ hơn nhưng kém chính xác). Single-flight, timeout → `pending` + `await_answer`, circuit-breaker khi chạm hạn mức.
- **RAG (S2)**: nguồn `git`/`dir`/`web`; chunk cha–con; hybrid BM25+vector (RRF); **trích dẫn được kiểm chứng**; file nguồn đổi thì card bị đánh dấu stale, được trả ngay và làm mới nền.
- **Probe (S3)**: hỏi ngược worker qua long-poll, giới hạn token/số người/hạn chót, negative cache, câu trả lời muộn vẫn được thu nạp.
- **Curate**: lọc secret xác định, LLM quyết định, code (không phải LLM) ghi file.
- **Biết câu trả lời có được tái sử dụng không:** tab Requests có cột "Tái sử dụng" (có / một phần / không, kèm quyết định của router và card liên quan), và mỗi câu trả lời cho worker có dòng "Tái sử dụng: …". Khi nguồn chỉ trả lời được một phần, worker nhận phần tìm được kèm nhãn "CHƯA ĐỦ" và phần còn thiếu (không lưu thành card); câu không tìm thấy không bị tìm lại trong 15 phút. Token không có project chứa tri thức sẽ nhận lời giải thích thay vì MISS trơn.
- **Tài liệu tải lên** (tab "Tài liệu" trên dashboard, tối đa 100 MB mỗi file): md/txt/code đọc trực tiếp; docx/pptx/xlsx/odt trích văn bản bằng `unzip`; pdf bằng `pdftotext` (nếu có) hoặc agent tự đọc; ảnh do agent đọc; zip được giải nén. File được lập chỉ mục để tìm kiếm ngay, rồi orchestrator đọc và lưu thành card (chỉ giữ card có trích dẫn kiểm chứng được). Xoá tài liệu thì xoá luôn card và chỉ mục của nó.
- **ACL theo project** xuyên suốt; **Dashboard** cho thống kê, tài liệu, card, nguồn, cài đặt, worker, request, inbox/probe.
- **Worker kit đa agent, theo từng thư mục dự án**: `kb.mjs init/add/list/doctor/sync/remove` (người dùng tự chọn thư mục nào dùng orchestrator), `probe-responder.mjs`; cả hai với `--agent claude|codex|agy`. Kết nối MCP gắn với một project (`/mcp?project=…`) nên phiên chỉ thấy và chỉ ghi vào project đó.

## 3. Giới hạn đã biết (trung thực)

- **Chi phí/độ chính xác đã đo (pilot, Sonnet, 8 task, một lần chạy mỗi nhánh):** worker + kb dùng ít token hơn 27% nhưng chi phí USD gần bằng worker tự làm (1,10 so với 1,08 USD): token của orchestrator đắt hơn token đọc cache của worker. Câu hỏi diễn đạt lại sau khi kho có card: 18,3k → 2,4k token orchestrator (kho nhỏ, Haiku). Các điểm yếu thấy được: câu **không có đáp án** vẫn tốn nhiều (agent tìm không ra), tái sử dụng giữa các task khác nhau thấp, và khi nguồn **mâu thuẫn nhau** (ví dụ tài liệu ghi bản gói cũ trong khi tài liệu khác ghi bản mới hơn) hệ thống không biết bên nào đúng. Worker thường **không tự gọi** `publish_result`. Số liệu và biểu đồ: `benchmark.html`; kịch bản đo đầy đủ chưa chạy: `BENCHMARK-SCENARIO.md`.
- Upload: xlsx chỉ trích chuỗi văn bản (không có số), thẻ từ ảnh có độ tin tối đa 0,6 (không kiểm chứng được trích dẫn), tải cùng nội dung hai lần thì có thẻ trùng (chưa có bước gộp).
- Embedder mặc định `hash` là fuzzy-lexical **không có ngữ nghĩa** (liên quan ~0.3–0.6, không liên quan ~0.1; ngưỡng tự động 0.5). Cần diễn đạt đa dạng → `KB_EMBEDDER=transformers:…` (đã code, **chưa chạy thử**; ngưỡng 0.88 chưa hiệu chỉnh).
- Codex: chưa kiểm chứng gọi tool `ask` bằng model thật, `--token-in-config`, và probe responder thật; token của responder là ước tính (codex không báo). agy: không có cơ chế tắt web riêng cho `--centralize`, không có cờ chỉ-đọc cho probe responder (dựa vào việc headless từ chối thao tác cần xác nhận).
- Chi phí một câu trả lời probe trên laptop người trả lời (đo thực tế): claude ~8k token, agy ~16.5k; trần mặc định 20k/ngày.
- Chunker code dùng heuristic (regex), chưa phải tree-sitter. Chưa có rerank.
- Kênh probe chỉ dùng long-poll (không WebSocket/SSE).
- Relay/WireGuard/Caddy/systemd/launchd là cấu hình mẫu **chưa được chạy thử** trong môi trường này.
- "Token worker tiết kiệm" trên dashboard là **ước tính** theo `baseline_tokens` (giả định 20k/câu hỏi), không phải số đo.
- Đã chạy thật với `claude` (haiku): S4, S2, curate, S3. Chưa thử thật: S4 với web (`s4_web`), embedder `transformers`.
- Cần Node ≥ 22.13 cho gateway (`node:sqlite` vẫn ghi là experimental). Đã chạy thử Node 22+ trên macOS; Linux/Windows chưa thử.

## 4. Cấu trúc

```
src/         gateway: config, cards, db, embed, retrieve, chunker, sources, rag, runner, prompts, research,
             probes, curate, service, mcp, admin, app, jobs, main, dashboard.html
test/        node:test (LLM giả, git/web/HTTP thật cục bộ)
knowledge/   card mẫu
worker-kit/  kb.mjs (đăng ký thư mục dự án), install.mjs (cấp thấp), probe-responder.mjs,
             lib/agents.mjs (cài/gỡ/adapter cho claude/codex/agy), lib/registry.mjs, skills/kb-research
infra/       relay (Caddy), wireguard, service (systemd/launchd)
scripts/     netcheck.ts
docs/        ADMIN.md, SETUP.md, DEPLOY.md, ARCHITECTURE.md, tài liệu thiết kế (HTML) và kết quả đo
```

## Phát hành worker kit (`kb`)

Worker cài bằng `npm install -g agent-kb-worker`. Publish tay: tăng `version` trong `worker-kit/package.json`, rồi `cd worker-kit && npm publish` (cần token npm bypass 2FA hoặc `--otp=<mã>`). Phát hành: tăng `version` trong `worker-kit/package.json`, commit, rồi
`git tag worker-kit-v<version> && git push --tags`. Workflow `release-worker-kit` đính tarball vào GitHub Release và,
nếu repo có secret `NPM_TOKEN` (npm automation token), publish lên npm.
Release luôn có file tên cố định `agent-kb-worker.tgz`, nên URL `releases/latest/download/agent-kb-worker.tgz` không đổi.
