# Hướng dẫn cài đặt

Hệ thống có hai phía:

| Phía | Máy | Chạy gì | Ai làm |
|---|---|---|---|
| **Orchestrator** | một máy trung tâm | gateway (Node) + Claude Code CLI + kho tri thức + dashboard | quản trị viên, làm một lần |
| **Worker** | mỗi laptop | một agent hỗ trợ MCP (Claude Code, Codex, Antigravity/agy, …) + MCP `koa` + quy tắc/skill (+ tuỳ chọn probe responder) | mỗi thành viên, làm một lần |

Luồng: worker gọi tool `ask` → gateway trả từ kho hoặc nhờ Orchestrator (`claude -p`) research một lần rồi lưu lại.
Kiến trúc và giới hạn: xem `ADMIN.md` và `ARCHITECTURE.md`; việc cài cho người dùng cuối ngắn gọn nằm ở `../README.md`. Chạy qua proxy/VPN/relay: xem `DEPLOY.md`.

---

## Phần A. Cài Orchestrator

### A1. Yêu cầu

| Thứ | Ghi chú |
|---|---|
| Node.js **≥ 22.13** | dùng `node:sqlite` có sẵn (vẫn ghi là experimental, có thể thấy cảnh báo) |
| `git` | chỉ cần nếu thêm nguồn kiểu git |
| Claude Code CLI (`claude`) | đã **đăng nhập** (`claude login`) hoặc có `ANTHROPIC_API_KEY` trong môi trường chạy gateway |
| Mạng đi ra | tới `api.anthropic.com` và các nguồn bạn thêm. Chạy `npm run netcheck` để kiểm tra |

Kiểm tra nhanh:
```bash
node -v            # >= v22.13
claude --version
git --version
```

> Về xác thực: CLI chạy được bằng đăng nhập sẵn hoặc API key, đổi qua lại không phải sửa mã. Anthropic khuyến nghị API key
> cho dịch vụ dùng chung nhiều người; đăng nhập gói thuê bao dành cho dùng cá nhân. Hãy tự kiểm tra điều khoản hiện hành
> trước khi cho nhiều người dùng chung. Hạn mức của gói thuê bao được tính chung với mọi việc khác bạn làm bằng `claude`.

### A2. Cài đặt

```bash
git clone <repo> agent-orchestrator && cd agent-orchestrator    # hoặc dùng thư mục hiện có
npm install
npm run typecheck && npm test        # tuỳ chọn: 70 test, dùng LLM giả nên không tốn token
npm run netcheck                     # kiểm tra claude CLI và đường ra Internet
```

### A3. Cấu hình

Cấu hình bằng biến môi trường (các biến `KB_*` cũ vẫn được đọc dự phòng). Bắt buộc phải có ít nhất một trong hai: `KOA_ADMIN_TOKEN` hoặc `KOA_TOKENS`.

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `KOA_ADMIN_TOKEN` | (trống) | token vào dashboard/admin API. Trống thì dashboard bị tắt |
| `KOA_TOKENS` | (trống) | worker cố định: `ten:token[:proj1+proj2],…`. Có thể bỏ qua và tạo worker trong dashboard |
| `KOA_HOST` | `0.0.0.0` | địa chỉ nghe. Mặc định mọi giao diện: máy khác dùng được với token đúng. `127.0.0.1` = chỉ máy này |
| `KOA_PORT` | `8787` | cổng |
| `KOA_ADMIN_FROM` | `local` | nơi được vào dashboard/admin API: `local` = chỉ trực tiếp từ chính máy này (request qua tunnel/proxy bị 404); `any` = mọi địa chỉ (chỉ dùng trên mạng tin cậy) |
| `KOA_TLS_CERT`, `KOA_TLS_KEY` | (trống) | file PEM để phục vụ HTTPS trực tiếp (phải đặt cùng nhau) |
| `KOA_PUBLIC_URL` | (trống) | địa chỉ gửi cho worker nếu khác địa chỉ tự phát hiện (tên miền, reverse proxy) |
| `KOA_ROOT` | `./knowledge` | thư mục kho card — **nguồn sự thật, cần sao lưu** |
| `KOA_DB` | `./data/index.db` | file index (dựng lại được bằng `npm run reindex`) |
| `KOA_INBOX` | `./inbox` | kết quả worker nộp, chờ curate |
| `KOA_DATA` | `./data` | mirror nguồn git/web |
| `KOA_GIT` | tắt | `1` = tự commit thay đổi card nếu `KOA_ROOT` là git repo |
| `KOA_EMBEDDER` | `hash` | `hash` (không phụ thuộc, không hiểu ngữ nghĩa) hoặc `transformers:<model>` (chưa kiểm chứng) |
| `KOA_CLAUDE_BIN` | `claude` | đường dẫn CLI nếu không nằm trong `PATH` |
| `KOA_CLI_LEAN` | bật | `0` để tắt chế độ tối giản của CLI |

Token nên là chuỗi ngẫu nhiên dài: `openssl rand -base64 32`.

### A4. Chạy

```bash
export KOA_ADMIN_TOKEN="$(openssl rand -base64 32)"    # lưu lại giá trị này
npm run dev
```
Kết quả mong đợi:
```
Indexed 4 cards
koa gateway listening on 127.0.0.1:8787
            MCP:       http://127.0.0.1:8787/mcp
            dashboard: http://127.0.0.1:8787/dashboard
```
Kiểm tra: `curl -s localhost:8787/healthz` → `{"ok":true}`.

Chạy lâu dài (tự khởi động, tự restart): dùng `infra/service/koa-gateway.service` (Linux) hoặc `infra/service/com.koa.gateway.plist`
(macOS). Dịch vụ **phải chạy bằng user đã `claude login`**. Biến môi trường mẫu: `infra/service/koa-gateway.env.example`.

### A5. Cấu hình trên dashboard

Mở `http://127.0.0.1:8787/dashboard`, nhập `KOA_ADMIN_TOKEN`.

0. **Project → khai báo hồ sơ dự án** (làm đầu tiên). Orchestrator này giữ tri thức của **đúng một dự án**; hồ sơ nói dự án đó là gì và khi nào worker nên / không nên hỏi kho. Điền:
   - *Tên* và *Mô tả ngắn* (dự án làm gì, gồm repo/thành phần nào);
   - *Dùng kho khi…*: mỗi dòng một tình huống thuộc dự án ("hỏi về kiến trúc module X", "quy ước đặt tên API");
   - *KHÔNG dùng kho khi…*: mỗi dòng một tình huống ngoài dự án ("việc thuộc repo web-frontend", "câu hỏi về framework công khai").

   Nên viết cụ thể: agent so khớp prompt với các dòng này để quyết định có gọi kho hay không. Giới hạn: tên 60 ký tự, mô tả 600, tối đa 12 dòng mỗi danh sách, mỗi dòng 200 ký tự. Xem trước ngay trong trang ("Worker sẽ nhận được"). Chưa khai báo thì worker nhận hướng dẫn chung "kho tri thức của team".
1. **Workers → tạo worker** cho từng người: nhập tên (`[A-Za-z0-9_.-]`) và danh sách project họ được xem
   (để trống = chỉ thấy tri thức `shared`). Copy **token** ngay, nó chỉ hiện một lần. Gửi riêng cho từng người.
2. **Tài liệu → tải tài liệu lên** (cách đơn giản nhất để đưa kiến thức vào kho): chọn file bất kỳ (md, txt, pdf, docx, xlsx, pptx, code, ảnh, zip; tối đa 100 MB mỗi file) và project. Orchestrator đọc file ở nền, lưu thành card, đồng thời lập chỉ mục để tìm kiếm ngay. Cột *Trạng thái*: `chờ đọc` → `agent đang đọc…` → `đã lưu` (có card) / `chỉ tìm kiếm` (chưa tạo được card; xem ghi chú) / `lỗi` (bấm *Đọc lại*). Xoá tài liệu thì xoá card và chỉ mục sinh ra từ nó. Cần `unzip` (docx/pptx/xlsx/zip) và tuỳ chọn `pdftotext` (pdf) trên máy chủ.
   Kiến thức còn đến từ kết quả worker nộp (`publish_result`, xem mục Curate).
2b. **Sources → thêm nguồn tri thức (S2)** nếu cần đọc cả repo/thư mục lớn hoặc website:
   | Loại | Vị trí | Ghi chú |
   |---|---|---|
   | `git` | URL hoặc đường dẫn repo | clone nông vào `KOA_DATA/mirrors`; repo riêng cần `git` đã có quyền truy cập trên máy này |
   | `dir` | đường dẫn **tuyệt đối** | đọc trực tiếp thư mục |
   | `web` | URL trang bắt đầu | crawl trong cùng origin/đường dẫn (hoặc theo allowlist glob), tôn trọng `robots.txt`, tối đa N trang |

   Đặt `Project` nếu nguồn chỉ cho một nhóm xem. Bấm **Sync**; xem trạng thái/lỗi ngay trong bảng.
   Đặt "Làm mới (phút)" > 0 để tự đồng bộ định kỳ. Chỉ admin mới thêm được nguồn: gateway sẽ gọi tới mọi URL bạn khai báo.
3. **Settings**: những mục đáng chú ý
   | Mục | Mặc định | Dùng để |
   |---|---|---|
   | `s3_enabled` | true | cho phép hỏi ngược worker |
   | `s4_enabled` | true | cho phép trả lời từ kiến thức nền (nhãn "chưa kiểm chứng", confidence ≤ 0.4, TTL 7 ngày) |
   | `s4_web` | false | cho S4 dùng WebSearch/WebFetch (chưa kiểm chứng với CLI thật) |
   | `agent_search` | true | agent tự đọc/grep card và nguồn để trả lời (thay cho S1+S2 theo BM25/vector); chỉ chạy khi worker xem được mọi project có trong kho |
   | `router_enabled` | true | trước khi tìm, một lần gọi LLM nhẹ so khớp câu hỏi với các card (`direct` / `compose` / `partial` / `none`) |
   | `router_max_cards` | 60 | số card đưa cho router xem; kho lớn hơn thì chỉ đưa các card giống câu hỏi nhất |
   | `t1_direct` | false | bật = trả thẳng theo độ giống BM25/vector khi khớp (rẻ, kém chính xác hơn router) |
   | `neg_cache_agent_min` | 15 | không chạy lại agent tìm cho cùng một câu hỏi trong chừng này phút nếu lần trước không có kết quả hoặc chỉ có một phần (tự xoá khi nguồn đồng bộ lại hoặc có tài liệu mới) |
   | `agent_timeout_ms` | 240000 | thời gian tối đa cho một lần agent tìm |
   | `upload_max_cards`, `upload_timeout_ms` | 15, 600000 | số card tối đa và thời gian tối đa khi agent đọc một tài liệu tải lên |
   | `model_synth`, `model_research`, `model_curate` | trống = mặc định của CLI | đặt `haiku` / `sonnet` để chọn model theo từng việc |
   | `cli_concurrency` | 2 | số tiến trình `claude` chạy cùng lúc; giữ nhỏ nếu dùng gói thuê bao |
   | `probe_max_workers`, `probe_max_tokens`, `probe_wait_ms`, `probe_deadline_ms` | 3, 300, 20000, 60000 | giới hạn hỏi ngược |
   | `ttl_*_days` | 365 / 30 / 3 | độ tươi theo `stable` / `slow` / `fast` |
   | `baseline_tokens` | 20000 | giả định token một worker tự research, chỉ dùng để **ước tính** "token tiết kiệm" |

### A6. Kiểm tra Orchestrator hoạt động

```bash
# 1) trả lời từ kho, không gọi LLM
npm run ask -- "Orchestrator chạy bằng gì?"            # tier T0

# 2) câu hỏi chưa có: gọi claude thật (tốn một ít token)
npm run ask -- "Giao thức HTTP dùng cổng mặc định nào?" # tier S4, lần hai là T0
```
Trên dashboard: tab Overview thấy số yêu cầu theo tầng; tab Requests thấy từng câu; tab Inbox & Probes thấy các lần gọi LLM.

### A7. Vận hành thường xuyên

| Việc | Cách |
|---|---|
| Thêm tri thức nội bộ có sẵn | thêm file `knowledge/cards/<xx>/<id>.md` (xem card mẫu), rồi `npm run reindex` |
| Xử lý inbox ngay | dashboard → Inbox & Probes → "Curate ngay"; nếu không bấm thì gateway tự chạy mỗi `curate_interval_min` phút (mặc định 10) |
| Sửa/ghim/lưu trữ card | dashboard → Cards |
| Thu hồi token worker | dashboard → Workers → Thu hồi |
| Sao lưu | thư mục `KOA_ROOT` (nên là git repo + `KOA_GIT=1`). `KOA_DB` dựng lại được, nhưng nguồn S2 cần Sync lại |
| Lệnh CLI khác | `npm run reindex`, `npm run ask -- "<q>" [projects]`, `npx tsx src/main.ts curate`, `… sync <source-id>`, `… worker-add <tên> [projects]` |

---

## Phần B. Cài Worker (mỗi laptop)

**Nguyên tắc: người dùng tự chọn thư mục dự án nào dùng orchestrator.** Chỉ agent chạy trong thư mục đã đăng ký (và thư mục con của nó)
mới có MCP `koa` và gọi sang orchestrator; thư mục khác không bị đụng tới. Trong thư mục đã đăng ký, quy tắc/skill còn giới hạn `koa`
ở câu hỏi **thuộc phạm vi dự án** (câu hỏi chung agent tự làm). Danh sách thư mục do công cụ `koa` (`worker-kit/koa.mjs`) quản lý.

Worker **không bắt buộc là Claude Code**. Gateway nói chuẩn MCP (Streamable HTTP + `Authorization: Bearer`):

| Agent | Lệnh | Mức kiểm chứng (đã chạy thật trên máy phát triển) |
|---|---|---|
| **Claude Code** | `claude` | đầu cuối: đăng ký/gỡ theo thư mục, gọi tool, probe responder |
| **Google Antigravity** | `agy` | đầu cuối: client `agy` thật gọi tool `ask` trong thư mục và thư mục con, không có ở thư mục khác; probe responder thật |
| **OpenAI Codex CLI** | `codex` | cài/gỡ thật theo thư mục, `codex mcp list` đọc đúng (cả thư mục con); **chưa gọi được tool qua model thật** vì lúc thử Codex chưa đăng nhập. Probe responder chỉ thử với binary giả |
| Khác (Cursor, Gemini CLI, …) | `install.mjs --agent generic` | chỉ in hướng dẫn cấu hình; không tự động |

### B1. Yêu cầu
- Ít nhất một agent ở trên đã cài và **đăng nhập** (`claude --version`, `codex --version`, `agy --version`).
- Node.js (≥ 18; khuyến nghị bản 22) để chạy script.
- Công cụ `koa`: `npm install -g koa-worker` (gói không có phụ thuộc, chỉ dùng thư viện chuẩn của Node). Không dùng npm thì chép thư mục `worker-kit/` của repo về và chạy `node worker-kit/koa.mjs`.
- Từ quản trị viên: **URL gateway** (kết thúc bằng `/mcp`), **token của bạn**, **tên project** và vài chữ mô tả **phạm vi** của nó.
  Dashboard → Workers → tạo worker sẽ hiện sẵn các lệnh bên dưới.
- Laptop tới được URL đó (cùng máy: `http://127.0.0.1:8787/mcp`; khác máy: xem `DEPLOY.md`).

### B2. Đăng ký thư mục dự án

```bash
# 1) một lần: lưu địa chỉ + token vào ~/.koa-worker/config.json (chmod 600)
koa init --url http://127.0.0.1:8787/mcp --token <token-của-bạn>

# 2) cho từng thư mục dự án muốn dùng orchestrator
koa add ~/work/billing --project billing \
     --topic "Billing: API thanh toán, rate limit, quy ước nội bộ" --agent claude
```

| Lệnh | Việc làm |
|---|---|
| `koa.mjs init --url … [--token …] [--agent …] [--no-save-token]` | lưu cấu hình; `--no-save-token` thì dùng biến `KOA_TOKEN` mỗi lần |
| `koa.mjs add <thư mục> [--project P] [--topic "…"] [--agent claude,codex,agy\|auto] [--with-rules] [--no-rules] [--share] [--centralize] [--block-web] [--token-in-config] [--dry-run]` | đăng ký và cài cho thư mục (chạy lại để thêm agent hoặc đổi cờ; không nhân đôi; tự dọn cấu hình `kb` cũ nếu có) |
| `koa.mjs list [--json]` | các thư mục đang dùng orchestrator, agent, project, phạm vi |
| `koa.mjs doctor` | kiểm tra gateway, token, quyền với từng project, và từng thư mục (file còn đủ không, agent còn trên PATH không); thoát mã 1 nếu có vấn đề |
| `koa.mjs sync [--dry-run]` | áp dụng lại cho mọi thư mục (sau khi đổi URL/token, nâng cấp agent, hoặc nâng cấp từ `kb` sang `koa`) |
| `koa.mjs remove <thư mục> [--agent a] [--dry-run]` | gỡ khỏi một thư mục (hoặc chỉ một agent): xoá đúng những gì đã ghi, trả lại file của bạn nguyên trạng |

Ý nghĩa các cờ của `add`:
- `--project`: gắn thư mục với một project trên kho. Kết nối MCP trỏ tới `…/mcp?project=<tên>`: phiên chỉ thấy tri thức của project đó (+ phần dùng chung)
  và mọi thứ nó nộp lên thuộc về project đó, dù agent truyền tham số gì. Token phải được cấp project này (nếu không: 403).
- `--topic`: phạm vi bằng lời, ghi vào skill và quy tắc để agent biết khi nào **không** gọi kho. Không có thì dùng tên project.
- `--agent`: `claude`, `codex`, `agy`, danh sách, hoặc `auto` (mọi agent tìm thấy trên PATH; mặc định).
- `--with-rules`: **thêm** skill `koa-research` và khối quy tắc vào thư mục dự án. **Mặc định không có** vì không cần (xem "Hướng dẫn mà agent nhận được"). Lựa chọn được nhớ cho thư mục đó; `sync` giữ nguyên chế độ.
- `--no-rules`: quay lại chế độ mặc định và **gỡ** skill/khối quy tắc đã cài trước đó (nội dung riêng của bạn trong `AGENTS.md`/`CLAUDE.md` được giữ).
- `--share` (cùng `--with-rules`): ghi quy tắc/skill thành file bình thường của dự án để cả team commit (mặc định là file cá nhân, giấu khỏi git).
- `--centralize`: quy tắc chặt hơn ("không tự web-search cho câu hỏi thuộc phạm vi").
- `--block-web`: chặn hẳn công cụ web của agent cho **mọi** prompt trong thư mục (Claude: deny `WebSearch`/`WebFetch`; agy không hỗ trợ; Codex ở phạm vi thư mục chưa hỗ trợ).
- `--token-in-config` (Codex): ghi token vào `.codex/config.toml` thay vì biến môi trường (chmod 600). **Chưa kiểm chứng với Codex thật.**

Chỉ nên đăng ký thư mục của **một dự án cụ thể**: `koa add` từ chối `~` và `/`.
Phạm vi áp dụng đã kiểm chứng với binary thật: agent mở ở thư mục đã đăng ký **hoặc thư mục con của nó** (đã thử với Claude, Codex và agy) có `koa`; thư mục anh em khác thì không.

Mỗi agent được cài như sau (đường dẫn tính từ thư mục dự án `<dir>`):

| | Claude Code | Codex | Antigravity (agy) |
|---|---|---|---|
| MCP server `koa` | `claude mcp add --scope local` chạy trong `<dir>` (riêng tư, theo thư mục, không nằm trong repo) | `<dir>/.codex/config.toml` (**chỉ được đọc khi dự án đã tin cậy**) | `<dir>/.agents/mcp_config.json` (chmod 600) |
| Quy tắc (khối `koa-worker-kit:begin/end`), **chỉ với `--with-rules`** | `CLAUDE.local.md` (cá nhân; `CLAUDE.md` nếu `--share`) | `AGENTS.md` | `AGENTS.md` |
| Skill `koa-research`, **chỉ với `--with-rules`** | `<dir>/.claude/skills/` | `<dir>/.agents/skills/` | `<dir>/.agents/skills/` |
| Cho phép tool không hỏi | `<dir>/.claude/settings.local.json`: `mcp__koa__*` | (Codex có thể hỏi xác nhận lần đầu) | `~/.gemini/antigravity-cli/settings.json`: `mcp(koa/*)` (cấp người dùng; agy không có file quyền theo workspace, luật chỉ có tác dụng khi có server tên `koa`) |
| Token ở đâu | trong cấu hình MCP riêng tư của Claude | **biến môi trường `KOA_TOKEN`** (không ghi file) | chữ thường trong `.agents/mcp_config.json` |
| Giấu khỏi git (`.git/info/exclude`) | `settings.local.json`, `CLAUDE.local.md`, skill | `.codex/config.toml`, skill | `mcp_config.json` (và `.bak`), skill |

Các file chứa token hoặc chỉ của riêng bạn được thêm vào `.git/info/exclude` của repo (không đụng `.gitignore` của team), kể cả file sao lưu `.bak`.
Mặc định không có file nào của team bị sửa (agy chỉ có thêm file quy tắc cá nhân `.agents/rules/koa.md`, giấu khỏi git; sau khi quản trị sửa hồ sơ, chạy `koa sync` để cập nhật). Nếu bạn dùng `--with-rules`, `AGENTS.md` là file chung của dự án nên **không** bị giấu: hãy xem `git diff` trước khi commit.

Lưu ý riêng:
- **Codex:** (1) đặt `export KOA_TOKEN=<token>` trong shell dùng để chạy Codex (`~/.zshrc`/`~/.bashrc`); ứng dụng mở ngoài shell sẽ không thấy biến và MCP báo 401.
  (2) Codex chỉ đọc `.codex/config.toml` của dự án đã tin cậy: mở Codex trong thư mục và chọn trust, hoặc thêm vào `~/.codex/config.toml`
  `[projects."<đường-dẫn-THẬT>"]` với `trust_level = "trusted"` (lệnh `add` in sẵn đoạn này; trên macOS `/var/...` phải ghi là `/private/var/...`). Công cụ **không tự cấp trust** thay bạn.
- **agy:** lần đầu chạy trong thư mục, chấp nhận tin cậy thư mục đó.
- Nhiều agent trong cùng một thư mục dùng chung một khối `AGENTS.md` và một skill; `koa remove --agent X` giữ lại phần agent còn lại cần.

#### Hướng dẫn mà agent nhận được (sinh từ hồ sơ dự án)

Nguồn duy nhất là hồ sơ trên dashboard (tab Project). Nó đến agent qua **chính kết nối MCP**, không cần file nào:

| Lớp | Nằm ở đâu | Khi nào cập nhật |
|---|---|---|
| **Server instructions** (mặc định) | trường `instructions` trong bắt tay MCP: Claude Code đưa vào system prompt, client khác hiển thị cho model | ngay ở kết nối MCP kế tiếp |
| **Mô tả công cụ `ask`** (mặc định) | nêu phạm vi và "KHÔNG dùng cho câu hỏi chung hoặc dự án khác" | ngay ở kết nối kế tiếp |
| **Ngữ cảnh thư mục** (có sẵn) | agent chạy trong thư mục dự án nên biết đang làm dự án nào; `koa` chỉ có mặt ở thư mục đã đăng ký | — |
| Skill `koa-research` + khối quy tắc (**tuỳ chọn**, `--with-rules`) | file trong thư mục dự án, có mục "Khi nào dùng / KHÔNG dùng" lấy từ hồ sơ | khi worker chạy `koa add`/`koa sync` |

Đã đo bằng Claude Code (haiku) trong thư mục Temenos với hồ sơ một dòng: chỉ MCP (không file) cho kết quả như khi có skill và quy tắc (5/5 prompt đúng, gồm 2 prompt thuộc dự án và 3 prompt không liên quan). Không có hồ sơ thì agent bỏ sót một câu hỏi thuộc dự án nhưng không nêu tên dự án (mô tả công cụ chung chung nên nó coi là kiến thức phổ thông): vì vậy nên khai báo ít nhất tên và một dòng mô tả. Với agy thì chỉ MCP **không đủ** (đo trong cùng thư mục: 0 lần gọi koa cho 2 prompt thuộc dự án), nên chế độ mặc định ghi thêm một file quy tắc cá nhân `<dir>/.agents/rules/koa.md` (`trigger: always_on`, giấu khỏi git; `--scope user`: `~/.gemini/config/rules/koa.md`); có file này agy gọi koa đúng ở 2/2 prompt thuộc dự án. Chưa đo Codex.

Với chế độ mặc định, quản trị sửa hồ sơ là xong. Chỉ khi worker dùng `--with-rules` mới cần `koa sync`; khi đó `koa doctor` so khối quy tắc trong thư mục với hồ sơ hiện tại và báo `✗ … khớp hồ sơ dự án hiện tại` nếu đã cũ.
Không lấy được hồ sơ (không có token cho agent đó, hoặc gateway tắt) thì `koa` dùng **hồ sơ đã lưu lần trước** thay vì ghi đè file bằng bản chung. Đổi sang orchestrator khác (`koa init --url` mới) thì hồ sơ đã lưu bị bỏ.
`--topic "…"` chỉ ghi đè câu mô tả phạm vi (các dòng dùng/không dùng vẫn lấy từ hồ sơ); `--topic ""` xoá topic đã lưu.

Đã đo bằng Claude Code (haiku) và agy thật, trong cùng một thư mục dự án và với hồ sơ ở trên: prompt thuộc dự án đi qua kho (gateway ghi nhận +1 yêu cầu); câu hỏi Java chung và câu hỏi về phần bị loại trừ trong hồ sơ (`l3-code`, `dsf-upload`) **không** gọi kho. Chưa đo với Codex vì chưa đăng nhập.

### B3. Kiểm tra

```bash
koa doctor
```
Mong đợi: `✓ gateway`, `✓ token + project "…": hợp lệ`, và `✓` cho từng agent/thư mục. Rồi **mở agent trong thư mục đã đăng ký** (khởi động lại nếu đang mở):
- Claude Code: `/mcp`. Codex: `codex mcp list`. agy: `/mcp` trong phiên.
- Hỏi: *"Dùng tool ask của koa để hỏi: <một câu thuộc dự án>"* → nhận câu trả lời có nhãn `[T0 …]`/`[S2 …]`.
- Mở agent ở một thư mục **chưa** đăng ký: không có server `koa`.

Cách đọc nhãn trong câu trả lời:

| Nhãn | Ý nghĩa |
|---|---|
| `T0` / `T1` / `S1` / `S2` + `fresh` | từ kho/nguồn đã kiểm chứng, dùng được |
| `stale` | có thể đã cũ, đang được làm mới nền |
| `S3` / `S4`, "CHƯA ĐƯỢC KIỂM CHỨNG" | gợi ý từ đồng nghiệp hoặc kiến thức nền; kiểm chứng trước khi dựa vào |
| `ĐANG XỬ LÝ (request_id=N)` | còn đang research/chờ đồng nghiệp → gọi `await_answer(request_id=N, wait_seconds=20)` |
| `KHÔNG CÓ câu trả lời` | kho và các nguồn không có; tự tìm hiểu rồi `publish_result` |

Đã đo bằng model thật (Claude haiku và agy): trong thư mục đã đăng ký, prompt về dự án đi qua kho (gateway ghi nhận +1 yêu cầu),
prompt không liên quan ("thủ đô của Pháp") bỏ qua kho (không thêm yêu cầu nào).

### B4. Tập trung research về Orchestrator

Mặc định agent vẫn được tự tìm hiểu như thường khi cần. Muốn mạnh tay hơn:
- `--centralize`: quy tắc yêu cầu không tự web-search cho câu hỏi thuộc phạm vi. Chỉ là quy tắc, agent vẫn có thể bỏ qua.
- `--block-web`: chặn hẳn công cụ web của agent cho **mọi** prompt trong thư mục (kể cả prompt không liên quan `koa`). Claude: deny `WebSearch`/`WebFetch` trong `settings.local.json`. agy: không có cơ chế tài liệu hoá. Codex: chưa hỗ trợ ở phạm vi thư mục.

Chỉ bật sau khi bạn thấy `ask` trả lời ổn, và nên giữ **S4 bật** trên dashboard; nếu không, câu hỏi không ai trả lời được sẽ để agent không còn đường tự tra cứu.

### B5. Tuỳ chọn: cho Orchestrator hỏi ngược laptop của bạn (S3)

Chạy một tiến trình nền nhỏ; nó chỉ kết nối **ra** gateway, không mở cổng nào. Chọn agent bằng `--agent`:
```bash
node "$(npm root -g)/koa-worker/probe-responder.mjs" --agent claude \
  --url http://127.0.0.1:8787 --token <token-của-bạn> --cwd ~/notes,~/work/repo --daily-cap-tokens 20000
# --agent codex | --agent agy tương tự
```

- `--cwd`: **chỉ** các thư mục này được đọc để trả lời. Chọn thư mục bạn sẵn lòng chia sẻ.
- Chỉ trả lời khi nhận được câu hỏi; không có kiến thức liên quan thì trả "không biết" (gần như không tốn).
- Dùng đăng nhập của agent trên laptop bạn và tính vào hạn mức của bạn. Dừng bất cứ lúc nào bằng Ctrl+C;
  muốn chạy nền lâu dài, đặt vào `tmux` hoặc tự viết service gọi đúng lệnh trên.
- Tuỳ chọn khác: `--model <tên>`, `--bin <đường dẫn CLI>`, `--state-dir ~/.koa-probe`, `--wait-ms`.

Khác biệt giữa các agent (đo thực tế hoặc từ tài liệu):

| | claude | agy | codex |
|---|---|---|---|
| Chi phí một câu trả lời cần đọc file | ~8k token (đo thực tế) | ~16.5k token (đo thực tế, theo báo cáo của agy) | chưa đo; `codex` không báo token ở chế độ thường nên **ước tính theo ký tự (thấp hơn thực tế)** |
| Chỉ đọc? | `--tools Read,Grep,Glob` | không có cờ chỉ-đọc; chế độ headless từ chối mọi thao tác cần xác nhận (ghi, chạy lệnh). Thư mục `--cwd` phải được tin cậy: chạy `agy` một lần trong đó | `-s read-only` |
| Nhiều thư mục `--cwd` | có | có (`--add-dir`) | **chỉ thư mục đầu tiên** (`--add-dir` của Codex cấp quyền ghi) |
| Bỏ cấu hình riêng của bạn khỏi lời gọi | có (MCP/skill/settings) | `--disable-slash-commands` | `--ignore-user-config --ignore-rules` (cấu hình provider trong `config.toml` cũng bị bỏ qua; xác thực vẫn dùng `CODEX_HOME`) |

`--daily-cap-tokens` mặc định 20000 chặn **trước** mỗi lần gọi (lần cuối có thể vượt trần); quá trần thì tự trả "không biết".
Với agy, một câu trả lời đã gần bằng trần mặc định; tăng trần nếu muốn trả lời nhiều hơn một câu mỗi ngày.

### B6. Gỡ cài đặt

```bash
koa remove ~/work/billing              # cả thư mục
koa remove ~/work/billing --agent codex   # chỉ một agent
```
Chỉ xoá đúng những gì đã ghi: khối quy tắc (file bị xoá nếu chỉ còn khối đó, nếu không thì giữ nội dung của bạn), skill, mục `koa` (và `kb` cũ) trong cấu hình MCP
(giữ các server khác của bạn), quyền `mcp__koa__*` / `mcp__kb__*`, các dòng trong `.git/info/exclude`, và đăng ký MCP cục bộ của Claude. Đã kiểm chứng: sau khi gỡ,
thư mục về nguyên trạng, `git status` sạch. Không đụng tới mục `[projects."…"] trust_level` bạn tự thêm trong cấu hình Codex, và giữ luật `mcp(koa/*)` của agy (vô hại khi không còn server `koa`).
Thư mục đã bị xoá khỏi đĩa thì `remove` chỉ bỏ nó khỏi danh sách.

### B7. Cách khác: cài toàn cục hoặc một lần (không khuyến nghị)

`install.mjs` là công cụ cấp thấp mà `koa.mjs` dùng bên trong; vẫn dùng được trực tiếp:
```bash
# toàn cục: koa có mặt ở MỌI dự án (quy tắc vẫn giới hạn theo --topic)
node worker-kit/install.mjs --scope user --agent claude --url <URL> --token <TOKEN> --topic "<phạm vi>"
node worker-kit/install.mjs --scope user --agent claude --url <URL> --token <TOKEN> --uninstall   # gỡ
# một thư mục, không ghi vào danh sách của koa.mjs
node worker-kit/install.mjs --agent agy --dir ~/work/billing --project billing --url <URL> --token <TOKEN>
node worker-kit/install.mjs --agent generic --project billing --url <URL>     # agent khác: in hướng dẫn
```
Toàn cục cài vào `~/.claude`, `$CODEX_HOME` (mặc định `~/.codex`), `~/.agents/skills`, `~/.gemini` và dùng `claude mcp add --scope user` / `codex mcp add` / `agy mcp add`.

---

## Phần C. Thử cả hai phía trên một máy

Dùng khi bạn chỉ có một thiết bị. Máy đó vừa là Orchestrator vừa là worker; hai việc dùng chung đăng nhập `claude`.

1. Làm A2–A5 (đặt `KOA_ADMIN_TOKEN`, `npm run dev`).
2. Dashboard → Workers → tạo `me` → copy token.
3. Làm B2–B3: `koa.mjs init --url http://127.0.0.1:8787/mcp --token <token>`, `koa.mjs add <thư mục dự án> --project <tên>`, rồi `koa.mjs doctor` và mở agent trong thư mục đó.
4. Thử lần lượt:
   | Muốn thử | Cách |
   |---|---|
   | hit không LLM | hỏi "Orchestrator chạy bằng gì?" → T0 |
   | S2 (RAG) | Sources → thêm nguồn `dir` = thư mục `docs/` của repo, Sync, hỏi một thứ có trong docs → S2 có trích dẫn; hỏi lại → T0 |
   | làm mới khi nguồn đổi | sửa file trong nguồn, Sync lại, hỏi lại câu cũ → nhận `stale`, vài giây sau card được thay |
   | curate | bảo Claude gọi `publish_result`, rồi "Curate ngay" |
   | S3 | tạo worker thứ hai `me2`, chạy `probe-responder.mjs` bằng token của `me2` với `--cwd` là thư mục có ghi chú, rồi hỏi từ `me` (người hỏi không bao giờ được hỏi lại chính mình) |
5. Dọn sau khi thử: xoá card không muốn giữ trong dashboard (hoặc xoá thư mục `data/` và `inbox/`), `npm run reindex`, rồi `koa.mjs remove <thư mục>` (B6).

---

## Phần D. Xử lý sự cố

| Triệu chứng | Nguyên nhân thường gặp | Cách xử lý |
|---|---|---|
| Gateway thoát ngay: "Set KOA_ADMIN_TOKEN…" | chưa đặt `KOA_ADMIN_TOKEN` hoặc `KOA_TOKENS` | đặt một trong hai |
| Agent không thấy `koa` | agent không chạy **trong** thư mục đã đăng ký, hoặc cài chưa đủ | `koa.mjs list` rồi `koa.mjs doctor`; sửa bằng `koa.mjs sync` |
| `doctor`: 401 / 403 | token sai hoặc bị thu hồi / token chưa được cấp project này | xin token mới (`koa.mjs init --token …` rồi `sync`) / nhờ quản trị cấp project |
| `claude mcp add failed` khi `add` | `claude` không nằm trong `PATH` | thêm vào `PATH`; rồi `koa.mjs sync` |
| `koa.mjs add`: "Từ chối đăng ký thư mục home" | thư mục quá rộng | đăng ký thư mục của một dự án cụ thể |
| `ask` trả "ĐANG XỬ LÝ" mãi | đang chờ trả lời đồng nghiệp, hoặc chạm hạn mức LLM | `await_answer`; xem tab Inbox & Probes → Lần gọi LLM để thấy lỗi; probe tự hết hạn sau `probe_deadline_ms` |
| "Lỗi khi research: cannot run claude" | gateway không tìm thấy CLI | đặt `KOA_CLAUDE_BIN=/đường/dẫn/claude`; nếu chạy bằng service, kiểm tra `PATH` của service |
| "claude CLI failed … usage limit" | hết hạn mức của gói/API | chờ; gateway tạm dừng gọi CLI ~60 s và vẫn trả lời các câu đã có trong kho |
| Nguồn Sync báo lỗi | URL sai, git cần quyền, proxy/CA công ty | xem cột Trạng thái trong Sources; `npm run netcheck`; xem `DEPLOY.md` mục proxy |
| Hỏi diễn đạt khác nhưng vẫn miss | embedder `hash` không hiểu ngữ nghĩa | thêm alias vào câu hỏi của card (Cards → sửa), hoặc dùng embedder `transformers` (chưa kiểm chứng) |
| Lời cảnh báo `ExperimentalWarning: SQLite` | `node:sqlite` còn là experimental | bình thường; có thể ẩn bằng `NODE_NO_WARNINGS=1` |
| Codex: kết nối MCP bị 401 | biến `KOA_TOKEN` không có trong shell khởi chạy Codex | `export KOA_TOKEN=…` rồi chạy Codex từ shell đó; hoặc `koa.mjs add … --token-in-config` |
| Codex không thấy `koa` | dự án chưa được tin cậy (Codex bỏ qua `.codex/config.toml`) | mở Codex trong thư mục và chọn trust, hoặc thêm `[projects."<đường dẫn thật>"]` vào `~/.codex/config.toml` |
| agy: `no output produced — a tool required the "mcp" permission` | chạy `agy -p` (headless) mà chưa có luật cho phép MCP | `koa.mjs sync` (thêm `mcp(koa/*)` vào `permissions.allow`) |
| agy probe responder luôn trả "không biết" | thư mục `--cwd` chưa được tin cậy, hoặc không có ghi chú liên quan | chạy `agy` một lần trong thư mục đó và chấp nhận tin cậy |
| `add --agent auto`: không tìm thấy agent | không có `claude`/`codex`/`agy` trong `PATH` | cài agent, hoặc chỉ định `--agent` |
| Cổng 8787 đã dùng | tiến trình khác | đặt `KOA_PORT` khác và cài lại worker với URL mới |
| Probe không ai trả lời | không có worker nào đang chạy responder, hoặc không ai có quyền project đó | tab Workers xem "Lần poll cuối"; chạy responder (B5) |

Khi báo lỗi, đính kèm: dòng log của terminal chạy gateway, câu hỏi đã gõ, và tab Requests/Lần gọi LLM tương ứng trên dashboard.

---

## Phần E. Bảo mật — checklist

- [ ] `KOA_ADMIN_TOKEN` và token worker là chuỗi ngẫu nhiên dài; không commit vào git; gửi riêng từng người.
- [ ] Gateway mặc định nghe mọi giao diện và chỉ cần token worker đúng để gọi (không có allowlist). Dùng trên mạng tin cậy, hoặc bật HTTPS (`KOA_TLS_CERT`/`KOA_TLS_KEY`), hoặc `KOA_HOST=127.0.0.1` nếu chỉ dùng trên máy này. Dashboard và admin API luôn chỉ vào được từ chính máy chủ: **không** đổi `KOA_ADMIN_FROM=any` trừ khi tin mạng.
- [ ] Gán project cho worker đúng nhu cầu; nguồn riêng tư đặt `Project` tương ứng.
- [ ] Nhắc mọi người: **không nộp secret/dữ liệu cá nhân bằng `publish_result`**. Hệ thống có lọc tự động (khoá riêng bị loại, các dạng token/mật khẩu phổ biến bị che) nhưng đó là lưới an toàn, không phải đảm bảo.
- [ ] Câu hỏi của worker có thể được chuyển cho đồng nghiệp ở bước S3: đừng đưa nội dung nhạy cảm vào câu hỏi.
- [ ] `probe-responder`: chỉ khai báo `--cwd` là thư mục sẵn sàng chia sẻ.
- [ ] `~/.koa-worker/config.json` chứa token (chmod 600; dùng `koa.mjs init --no-save-token` nếu không muốn lưu). agy lưu token chữ thường trong `<dự án>/.agents/mcp_config.json` (chmod 600, giấu khỏi git, kể cả `.bak`); Codex ở chế độ mặc định chỉ giữ token trong biến môi trường. Thu hồi token trên dashboard nếu laptop bị mất.
- [ ] Sao lưu `KOA_ROOT` định kỳ.
