# Agent Orchestrator – Knowledge Gateway

Agent của bạn (Claude Code, Codex, Antigravity…) hỏi một **kho tri thức dùng chung của team** thay vì tự research.
Nếu kho chưa có, một agent trung tâm (Orchestrator) research **một lần** rồi lưu lại, người sau hỏi lại là có ngay,
nên cả team tốn ít token hơn.

- [Tôi là **người dùng (worker)** → cài nhanh cho agent của tôi](#dành-cho-người-dùng-worker-cài-nhanh-5-phút)
- [Tôi là **quản trị** → dựng máy Orchestrator](#dành-cho-quản-trị-dựng-orchestrator)
- Tài liệu đầy đủ: [`docs/SETUP.md`](docs/SETUP.md) · mạng/relay: [`docs/DEPLOY.md`](docs/DEPLOY.md) · thiết kế: [`docs/design.html`](docs/design.html)

---

## Dành cho người dùng (worker): cài nhanh 5 phút

**Bạn tự chọn thư mục dự án nào dùng orchestrator.** Chỉ agent (Claude Code, Codex, agy) chạy **trong thư mục đó hoặc thư mục con**
mới có MCP `kb` và gọi sang orchestrator. Mọi nơi khác không đổi gì: không MCP, không quy tắc, không tốn token thêm.
Ngay trong thư mục đã chọn, agent cũng chỉ hỏi kho với câu hỏi **thuộc phạm vi dự án**; câu hỏi chung (cú pháp, thư viện công khai…) nó tự làm như bình thường.

### Bạn cần
1. Một agent đã **cài và đăng nhập**: Claude Code (`claude`), OpenAI Codex (`codex`) hoặc Google Antigravity (`agy`).
2. Node.js ≥ 18 (`node -v`).
3. Thư mục **`worker-kit/`** của repo này (clone repo hoặc chép riêng thư mục đó; **không cần `npm install`**).
4. Từ quản trị: **URL** (dạng `http://<IP>:8787/mcp`) và **token của bạn**. Có token đúng là đủ để gọi; không cần cấu hình mạng nào khác.

### Bước 1. Lưu địa chỉ và token (một lần)
```bash
node worker-kit/kb.mjs init --url <URL> --token <TOKEN>
```
Lưu vào `~/.kb-worker/config.json` (chmod 600, có chứa token: giữ riêng tư). Không muốn lưu token: thêm `--no-save-token` và đặt biến `KB_TOKEN` mỗi lần chạy `add`/`sync`.

### Bước 2. Chọn thư mục dự án dùng orchestrator (lặp lại cho từng thư mục)
```bash
node worker-kit/kb.mjs add ~/work/billing
```
Chỉ vậy là đủ: tự phát hiện agent có trên máy (Claude Code, Codex, Antigravity) và cài cho thư mục đó. Mọi cờ dưới đây đều **tuỳ chọn**:

| Cờ | Dùng khi |
|---|---|
| `--agent claude` (hoặc `codex`, `agy`, `claude,codex`) | chỉ cài cho agent bạn chọn thay vì mọi agent có trên máy |
| `--project billing` | gắn thư mục với một project trên kho: phiên chỉ thấy tri thức của project đó (+ phần dùng chung) và những gì nó nộp lên thuộc về project đó. Token phải được cấp project này |
| `--topic "Billing: API thanh toán, quy ước"` | nói bằng lời kho này nói về gì, để agent biết khi nào **không** cần gọi kho. Không có thì dùng tên project |
| `--dry-run` | xem trước, chưa ghi gì |
| `--no-rules` / `--share` | không sửa `AGENTS.md`/`CLAUDE.md` / ghi quy tắc và skill thành file chung cho cả team commit |

Chạy lại nhiều lần vẫn an toàn. Các file cá nhân (cấu hình MCP chứa token, quy tắc riêng…) được **giấu khỏi git** qua `.git/info/exclude`, không đụng tới `.gitignore` của team.
Riêng khối quy tắc cho Codex/agy nằm trong `AGENTS.md` của dự án (thường được commit).

### Bước 3. Kiểm tra và dùng
```bash
node worker-kit/kb.mjs doctor      # gateway, token, quyền với project, và từng thư mục đã đăng ký
node worker-kit/kb.mjs list        # các thư mục đang dùng orchestrator
```
Rồi **mở agent trong thư mục đó** (khởi động lại nếu đang mở) và hỏi: *"Dùng tool ask của kb để hỏi: <một câu về dự án>"*. Nhãn `[T0 …]` hoặc `[S2 …]` là đã thông.
Từ đó bạn dùng agent như bình thường: nó tự gọi `ask` trước khi tra cứu những gì thuộc phạm vi dự án, và nộp kết luận có giá trị bằng `publish_result`.

| Nhãn trong câu trả lời | Nghĩa là |
|---|---|
| `T0` / `T1` / `S1` / `S2` + `fresh` | lấy từ kho/tài liệu của team, dùng được |
| `stale` | có thể đã cũ, đang được làm mới nền |
| `S3` / `S4`, "CHƯA ĐƯỢC KIỂM CHỨNG" | gợi ý từ đồng nghiệp hoặc kiến thức nền; kiểm chứng trước khi dựa vào |
| `ĐANG XỬ LÝ (request_id=N)` | còn đang research; agent sẽ gọi `await_answer` để lấy kết quả |
| `KHÔNG CÓ câu trả lời` | kho không có; agent tự tìm hiểu rồi nộp lại |

**Quy tắc quan trọng:** không bao giờ nhờ agent nộp (`publish_result`) mật khẩu, token, dữ liệu khách hàng hay thông tin nhạy cảm.
Hệ thống có lọc tự động nhưng đó chỉ là lưới an toàn. Câu hỏi của bạn cũng có thể được chuyển cho đồng nghiệp (bước S3), nên đừng đưa nội dung nhạy cảm vào câu hỏi.

### Quản lý
| Việc | Lệnh |
|---|---|
| Thêm agent khác vào thư mục đã đăng ký | `kb.mjs add <thư mục> --agent codex` |
| Gỡ một thư mục (hoặc một agent) | `kb.mjs remove <thư mục> [--agent codex]`: xoá đúng những gì đã ghi, trả lại file của bạn nguyên trạng |
| Đổi URL/token | `kb.mjs init --url … --token …` rồi `kb.mjs sync` (áp dụng lại cho mọi thư mục) |
| Sửa nhầm / hỏng | `kb.mjs doctor`, rồi `kb.mjs sync` |

### Lưu ý theo agent
- **Codex** chỉ đọc `.codex/config.toml` của dự án **đã tin cậy**: mở Codex trong thư mục và chọn trust (lệnh `add` in sẵn đoạn cấu hình nếu bạn muốn thêm tay, phải dùng đường dẫn thật). Đặt `export KB_TOKEN=<TOKEN>` trong shell dùng để chạy Codex (`~/.zshrc`), nếu không MCP báo 401.
- **agy:** lần đầu chạy trong thư mục, chấp nhận tin cậy thư mục đó.
- **Claude Code:** đăng ký MCP ở dạng riêng tư theo thư mục (không nằm trong repo).
- Cần chặn hẳn việc agent tự web-search: `--block-web` (chặn **mọi** prompt trong thư mục, không chỉ phạm vi của kb; agy không hỗ trợ). `--centralize` chỉ làm quy tắc chặt hơn.
- **Cho Orchestrator hỏi ngược máy bạn** (giúp đồng nghiệp khi bạn có ghi chú liên quan; tốn token của bạn, có trần mỗi ngày):
  `node worker-kit/probe-responder.mjs --agent claude --url <URL gốc> --token <TOKEN> --cwd ~/notes`. Chỉ thư mục trong `--cwd` được đọc. Chi tiết: `docs/SETUP.md` mục B5.
- Muốn kb có mặt ở **mọi** dự án (không khuyến nghị): `node worker-kit/install.mjs --scope user --agent claude --url … --token …`.

### Gặp lỗi?

| Triệu chứng | Cách xử lý |
|---|---|
| agent không thấy server `kb` | bạn có đang mở agent **trong** thư mục đã đăng ký không? (`kb list`); rồi `kb doctor` |
| `doctor`: token sai (401) | xin quản trị token mới, `kb init --token …`, `kb sync` |
| `doctor`: không có quyền với project (403) | nhờ quản trị cấp project đó cho token của bạn |
| Codex báo 401 khi gọi `kb` | `KB_TOKEN` chưa được export trong shell dùng để chạy Codex |
| Codex không thấy `kb` | chưa tin cậy thư mục (xem lưu ý Codex) |
| agy báo `a tool required the "mcp" permission` | `kb sync` (thêm luật `mcp(kb/*)`) |
| `add`: "Từ chối đăng ký thư mục home" | chọn thư mục của một dự án cụ thể, không phải `~` hay `/` |

Đã thử trên macOS; Linux/Windows chưa kiểm chứng. Sự cố khác: `docs/SETUP.md` Phần D.
**Mức kiểm chứng:** Claude Code và agy đã chạy thật đầu cuối (cài đặt, gọi tool `ask`, thư mục con, thư mục không đăng ký, gỡ). Codex đã chạy thật phần cài đặt và gỡ;
việc gọi tool qua model chưa kiểm chứng vì lúc thử Codex chưa đăng nhập. Nếu bạn dùng Codex và gặp lỗi, hãy báo lại.

---

## Dành cho quản trị: dựng Orchestrator

Yêu cầu: Node ≥ 22.13, `claude` CLI đã đăng nhập (hoặc `ANTHROPIC_API_KEY`), `git` nếu dùng nguồn git.

```bash
npm install
npm test                                       # 123 test, LLM giả nên không tốn token
KB_ADMIN_TOKEN=<chuỗi-ngẫu-nhiên> npm run dev  # gateway: http://127.0.0.1:8787 (dashboard: /dashboard, MCP: /mcp)
```

1. Mở `/dashboard`, nhập `KB_ADMIN_TOKEN`.
2. **Workers → tạo token** cho từng người, điền ô "Projects" là các project họ được dùng (token chỉ kết nối được tới project đã cấp). Trang hiện sẵn các lệnh `kb.mjs`; gửi riêng cho người đó cùng URL, tên project và phạm vi.
3. (Tuỳ chọn) **Sources** → thêm repo/thư mục/website làm nguồn tri thức, bấm Sync.
4. Kiểm tra: `npm run ask -- "Orchestrator chạy bằng gì?"`.

Gateway nghe mọi giao diện ngay từ đầu và **chỉ cần token worker đúng là gọi được** (không có cấu hình mạng nào khác). Địa chỉ cho worker hiện ở log khởi động và dashboard (tab Workers), ví dụ `http://192.168.1.6:8787/mcp`. Dashboard/admin API chỉ vào được trực tiếp từ chính máy chủ. Tuỳ chọn: `KB_HOST=127.0.0.1` (chỉ máy này), `KB_TLS_CERT`/`KB_TLS_KEY` (HTTPS). Chi tiết: `docs/DEPLOY.md`.
`docs/DEPLOY.md`. Chạy lâu dài (systemd/launchd), biến môi trường, sao lưu, xử lý sự cố: `docs/SETUP.md` Phần A và D.

Lệnh: `serve`, `reindex`, `ask "<q>" [projects]`, `curate`, `sync <source>`, `worker-add <name> [projects]`, `npm run netcheck`.

---

## Hệ thống hoạt động thế nào

```
worker ──ask()──▶ Gateway ─┬─ T0 exact cache ─┐ (không LLM)
                           ├─ T1 BM25 / vector ┘
                           └─ miss ─▶ Orchestrator (claude -p)
                                      S1 card nội bộ → S2 repo/tài liệu/web (RAG) → S3 hỏi ngược worker → S4 kiến thức nền/web
                                      └─ ghi card (nguồn, hash, confidence, TTL) ─▶ lần sau là T0
worker ──publish_result()──▶ inbox ──curate (lọc secret, LLM quyết create/merge/discard)──▶ card
```

- **Kho card** (markdown, nguồn sự thật) + index SQLite (FTS5 + vector) dựng lại được; card nhiều mức L0–L3, supersede thay vì sửa đè.
- **`ask`**: T0/T1 không dùng LLM; miss → thang S1→S4, single-flight, timeout → `pending` + `await_answer`, circuit-breaker khi chạm hạn mức.
- **RAG (S2)**: nguồn `git`/`dir`/`web`; chunk cha–con; hybrid BM25+vector (RRF); **trích dẫn được kiểm chứng**; file nguồn đổi thì card bị đánh dấu stale, được trả ngay và làm mới nền.
- **Probe (S3)**: hỏi ngược worker qua long-poll, giới hạn token/số người/hạn chót, negative cache, câu trả lời muộn vẫn được thu nạp.
- **Curate**: lọc secret xác định, LLM quyết định, code (không phải LLM) ghi file.
- **ACL theo project** xuyên suốt; **Dashboard** cho thống kê, card, nguồn, cài đặt, worker, request, inbox/probe.
- **Worker kit đa agent, theo từng thư mục dự án**: `kb.mjs init/add/list/doctor/sync/remove` (người dùng tự chọn thư mục nào dùng orchestrator), `probe-responder.mjs`; cả hai với `--agent claude|codex|agy`. Kết nối MCP gắn với một project (`/mcp?project=…`) nên phiên chỉ thấy và chỉ ghi vào project đó.

## Giới hạn đã biết (trung thực)

- Embedder mặc định `hash` là fuzzy-lexical **không có ngữ nghĩa** (liên quan ~0.3–0.6, không liên quan ~0.1; ngưỡng tự động 0.5). Cần diễn đạt đa dạng → `KB_EMBEDDER=transformers:…` (đã code, **chưa chạy thử**; ngưỡng 0.88 chưa hiệu chỉnh).
- Codex: chưa kiểm chứng gọi tool `ask` bằng model thật, `--token-in-config`, và probe responder thật; token của responder là ước tính (codex không báo). agy: không có cơ chế tắt web riêng cho `--centralize`, không có cờ chỉ-đọc cho probe responder (dựa vào việc headless từ chối thao tác cần xác nhận).
- Chi phí một câu trả lời probe trên laptop người trả lời (đo thực tế): claude ~8k token, agy ~16.5k; trần mặc định 20k/ngày.
- Chunker code dùng heuristic (regex), chưa phải tree-sitter. Chưa có rerank.
- Kênh probe chỉ dùng long-poll (không WebSocket/SSE).
- Relay/WireGuard/Caddy/systemd/launchd là cấu hình mẫu **chưa được chạy thử** trong môi trường này.
- "Token worker tiết kiệm" trên dashboard là **ước tính** theo `baseline_tokens` (giả định 20k/câu hỏi), không phải số đo.
- Đã chạy thật với `claude` (haiku): S4, S2, curate, S3. Chưa thử thật: S4 với web (`s4_web`), embedder `transformers`.
- Cần Node ≥ 22.13 cho gateway (`node:sqlite` vẫn ghi là experimental). Thư mục này chưa phải git repo.

## Cấu trúc

```
src/         gateway: config, cards, db, embed, retrieve, chunker, sources, rag, runner, prompts, research,
             probes, curate, service, mcp, admin, app, jobs, main, dashboard.html
test/        node:test (LLM giả, git/web/HTTP thật cục bộ)
knowledge/   card mẫu
worker-kit/  kb.mjs (đăng ký thư mục dự án), install.mjs (cấp thấp), probe-responder.mjs,
             lib/agents.mjs (cài/gỡ/adapter cho claude/codex/agy), lib/registry.mjs, skills/kb-research
infra/       relay (Caddy), wireguard, service (systemd/launchd)
scripts/     netcheck.ts
docs/        SETUP.md, DEPLOY.md, tài liệu thiết kế
```
