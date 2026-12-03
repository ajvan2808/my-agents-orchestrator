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
**Một orchestrator giữ tri thức của đúng một dự án**, và quản trị khai báo "hồ sơ dự án" (dự án là gì, khi nào nên / không nên hỏi kho) trên dashboard. Hồ sơ đó là nguồn duy nhất của hướng dẫn cho agent: agent chỉ hỏi kho với việc **thuộc dự án**; câu hỏi chung (cú pháp, thư viện công khai), hay phần khác của thư mục, nó tự làm như bình thường mà không gọi kho (đã đo bằng Claude Code và agy thật).

### Bạn cần
1. Một agent đã **cài và đăng nhập**: Claude Code (`claude`), OpenAI Codex (`codex`) hoặc Google Antigravity (`agy`).
2. Node.js ≥ 18 (`node -v`).
3. Thư mục **`worker-kit/`** của repo này (clone repo hoặc chép riêng thư mục đó; **không cần `npm install`**).
4. **URL và token: xin người quản trị orchestrator** (người chạy máy trung tâm). Bạn không tự tạo được hai thứ này.

   | Cần | Là gì | Lấy ở đâu |
   |---|---|---|
   | **URL** | địa chỉ của orchestrator trên mạng, **không phải đường dẫn thư mục**. Dạng `http://<IP máy orchestrator>:8787/mcp`, ví dụ `http://192.168.1.6:8787/mcp` | quản trị gửi cho bạn. Họ thấy nó ở dashboard, tab **Workers** (mục địa chỉ cho worker), hoặc trong log khi khởi động gateway |
   | **Token** | mật khẩu riêng của bạn, bắt đầu bằng `kbw_`; hiện **một lần** lúc tạo | quản trị tạo ở dashboard, tab **Workers → tạo worker** (đặt tên bạn và project bạn được xem) rồi gửi riêng cho bạn |

   Có URL và token đúng là đủ để gọi; không cần cấu hình mạng nào khác. Máy bạn phải tới được máy orchestrator qua mạng (cùng LAN hoặc VPN). Thử nhanh: `curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer <TOKEN>" <URL gốc không có /mcp>/profile` trả `200` là thông (`401` là sai token, không có kết quả là không tới được máy chủ).

### Bước 1. Lưu địa chỉ và token (một lần)
```bash
node worker-kit/kb.mjs init --url <URL> --token <TOKEN>
# ví dụ: node worker-kit/kb.mjs init --url http://192.168.1.6:8787/mcp --token kbw_xxxxxxxx
```
`<URL>` và `<TOKEN>` là hai giá trị quản trị đã gửi cho bạn (xem mục "Bạn cần"). Bước này chỉ **lưu** chúng vào máy bạn; chưa cài gì vào thư mục dự án nào (đó là bước 2).
Lưu vào `~/.kb-worker/config.json` (chmod 600, có chứa token: giữ riêng tư). Không muốn lưu token: thêm `--no-save-token` và đặt biến `KB_TOKEN` mỗi lần chạy `add`/`sync`.

### Bước 2. Chọn thư mục dự án dùng orchestrator (lặp lại cho từng thư mục)
```bash
node worker-kit/kb.mjs add <THƯ-MỤC-DỰ-ÁN>
```
**`<THƯ-MỤC-DỰ-ÁN>` là gì:** thư mục trên **máy của bạn** mà bạn sẽ mở agent (Claude Code, Codex, agy) để làm việc cho dự án này, thường là thư mục gốc của repo/workspace dự án. `~/work/billing` trong các ví dụ chỉ là tên minh hoạ; bạn thay bằng thư mục thật của mình.

**Lấy nó như thế nào** (chọn một):
| Cách | Làm |
|---|---|
| Đang đứng trong thư mục đó | `cd <thư mục dự án>` rồi chạy `node <đường dẫn tới worker-kit>/kb.mjs add .` (`.` là thư mục hiện tại) |
| Xem đường dẫn đầy đủ | `cd <thư mục dự án> && pwd` in ra đường dẫn tuyệt đối, ví dụ `/Users/an/work/billing`; copy làm tham số |
| Kéo thả | gõ `node worker-kit/kb.mjs add ` rồi kéo thư mục từ Finder/Explorer vào cửa sổ terminal |

Dạng đường dẫn đều được: tuyệt đối (`/Users/an/work/billing`), tương đối so với nơi bạn đang chạy lệnh (`../billing`), hoặc có `~`. Thư mục phải **đã tồn tại**; không đăng ký thư mục home hay thư mục gốc `/` (kb sẽ có mặt ở mọi nơi), hãy chọn thư mục của một dự án cụ thể. Có nhiều dự án thì chạy lệnh một lần cho mỗi thư mục. Đăng ký thư mục nào thì chỉ agent mở trong thư mục đó (và thư mục con) mới thấy `kb`.

Không cần tham số nào khác: lệnh tự phát hiện agent có trên máy (Claude Code, Codex, Antigravity) và cài cho thư mục đó. Mọi cờ dưới đây đều **tuỳ chọn**:

| Cờ | Dùng khi |
|---|---|
| `--agent claude` (hoặc `codex`, `agy`, `claude,codex`) | chỉ cài cho agent bạn chọn thay vì mọi agent có trên máy |
| `--project billing` | chỉ cần khi một gateway giữ nhiều project (kiểu cũ): phiên chỉ thấy tri thức của project đó |
| `--topic "…"` | ghi đè câu mô tả phạm vi do hồ sơ dự án cung cấp (hiếm khi cần). `--topic ""` xoá topic đã lưu để dùng lại hồ sơ |
| `--dry-run` | xem trước, chưa ghi gì |
| `--with-rules` | **thêm** skill `kb-research` và khối quy tắc (`CLAUDE.local.md`, hoặc `AGENTS.md` cho Codex/agy). Mặc định không cần: xem bên dưới. `--no-rules` quay lại chế độ mặc định, `--share` ghi chúng thành file chung cho cả team commit |

**Mặc định chỉ cài kết nối MCP và quyền gọi tool** (không ghi skill hay quy tắc vào repo của bạn, không đụng `AGENTS.md`). Hướng dẫn "khi nào nên hỏi kho" đến agent qua chính MCP server: hồ sơ dự án do quản trị khai báo được gửi dưới dạng `instructions` ở mỗi lần kết nối và nêu trong mô tả công cụ `ask`, còn thư mục agent đang chạy cho nó biết đang ở dự án nào. Đã đo với Claude Code: hành vi giống hệt khi có hay không có skill/quy tắc, và hồ sơ đổi là có hiệu lực ngay ở kết nối kế tiếp. Ngoại lệ **agy**: nó không hành động theo `instructions` của MCP, nên được ghi thêm một file quy tắc cá nhân `.agents/rules/kb.md` (giấu khỏi git; hồ sơ đổi thì chạy `kb sync`). Codex chưa đo.

Các file cá nhân (cấu hình MCP chứa token, quyền) được **giấu khỏi git** qua `.git/info/exclude`, không đụng tới `.gitignore` của team.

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

1. Mở `/dashboard`, nhập `KB_ADMIN_TOKEN`. **Tab Project: khai báo hồ sơ dự án** (tên, mô tả, "dùng kho khi…", "KHÔNG dùng kho khi…"). Đây là phần quyết định agent có dùng kho đúng chỗ hay không.
2. **Workers → tạo token** cho từng người, điền ô "Projects" là các project họ được dùng (token chỉ kết nối được tới project đã cấp). Trang hiện sẵn các lệnh `kb.mjs`; gửi riêng cho người đó cùng URL, tên project và phạm vi.
3. (Tuỳ chọn) **Sources** → thêm repo/thư mục/website làm nguồn tri thức, bấm Sync.
4. Kiểm tra: `npm run ask -- "Orchestrator chạy bằng gì?"`.

Gateway nghe mọi giao diện ngay từ đầu và **chỉ cần token worker đúng là gọi được** (không có cấu hình mạng nào khác). Địa chỉ cho worker hiện ở log khởi động và dashboard (tab Workers), ví dụ `http://192.168.1.6:8787/mcp`. Dashboard/admin API chỉ vào được trực tiếp từ chính máy chủ. Tuỳ chọn: `KB_HOST=127.0.0.1` (chỉ máy này), `KB_TLS_CERT`/`KB_TLS_KEY` (HTTPS). Chi tiết: `docs/DEPLOY.md`.
`docs/DEPLOY.md`. Chạy lâu dài (systemd/launchd), biến môi trường, sao lưu, xử lý sự cố: `docs/SETUP.md` Phần A và D.

Lệnh: `serve`, `reindex`, `ask "<q>" [projects]`, `curate`, `sync <source>`, `worker-add <name> [projects]`, `npm run netcheck`.

---

## Hệ thống hoạt động thế nào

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

## Giới hạn đã biết (trung thực)

- **Chi phí/độ chính xác đã đo (pilot, Sonnet, 8 task, một lần chạy mỗi nhánh):** worker + kb dùng ít token hơn 27% nhưng chi phí USD gần bằng worker tự làm (1,10 so với 1,08 USD): token của orchestrator đắt hơn token đọc cache của worker. Câu hỏi diễn đạt lại sau khi kho có card: 18,3k → 2,4k token orchestrator (kho nhỏ, Haiku). Các điểm yếu thấy được: câu **không có đáp án** vẫn tốn nhiều (agent tìm không ra), tái sử dụng giữa các task khác nhau thấp, và khi nguồn **mâu thuẫn nhau** (ví dụ tài liệu ghi bản gói cũ trong khi tài liệu khác ghi bản mới hơn) hệ thống không biết bên nào đúng. Worker thường **không tự gọi** `publish_result`. Số liệu và biểu đồ: `docs/benchmark.html`; kịch bản đo đầy đủ chưa chạy: `docs/BENCHMARK-SCENARIO.md`.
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
