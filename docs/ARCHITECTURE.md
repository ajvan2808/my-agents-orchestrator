# Agent Orchestrator – Kiến trúc (khớp với bản đã hiện thực)

> Cập nhật 2026-12-03 (router, agent tìm, upload tài liệu). Bản cũ (hook `get_context`, relay/Tailscale, Postgres) đã bỏ. Sơ đồ: `architecture.html`. Cài đặt: `../README.md` (worker), `ADMIN.md` (quản trị), `SETUP.md`, `DEPLOY.md`.

## 1. Vai trò
Một **orchestrator = bộ não tri thức của MỘT dự án**. Worker (Claude Code, Codex, Antigravity/`agy`) hỏi nó thay vì tự research, để giảm token và tránh research trùng.

**Làm:** trả lời câu hỏi từ kho; nhận kết quả worker nộp và curate thành card; tái sử dụng kết quả.
**Không làm:** phân rã/giao task; theo dõi ai đang làm gì; điều khiển worker. Không dựng LLM riêng: dùng Claude Code CLI headless (`claude -p`).

## 2. Thành phần
**Máy trung tâm (Gateway, Node ≥22.13, TypeScript)**
- HTTP: `/mcp` (MCP Streamable HTTP, stateless), `/profile`, `/probe/*` (token của worker); `/admin/*` và dashboard (token admin, **chỉ từ loopback**, `KOA_ADMIN_FROM=local`).
- Lắng nghe `0.0.0.0:8787`, công bố trực tiếp `http://<IP>:8787/mcp` (không relay/ngrok). **Token là cổng duy nhất**; TLS tuỳ chọn (`KOA_TLS_CERT/KEY`).
- **Tài liệu tải lên** qua tab "Tài liệu" (`PUT /admin/api/uploads`, mọi loại file ≤ 100 MB): lưu trong `KOA_DATA/uploads/<project>/`, trích văn bản (docx/pptx/xlsx/odt bằng `unzip`, pdf bằng `pdftotext`, zip giải nén), lập chỉ mục để tìm ngay, rồi agent đọc và ghi card (`src/uploads.ts`).
- Kho: card markdown (frontmatter, L0–L3, supersede) là nguồn sự thật; SQLite FTS5 (`node:sqlite`) là index dựng lại được; hash embedder (lexical) cho vector.
- Hàng đợi LLM (circuit breaker, giới hạn đồng thời), single-flight, negative cache.
- **Hồ sơ dự án** (`meta.profile`: tên, mô tả, dùng khi / không dùng khi), sửa ở tab Project của dashboard.

**Máy worker (`worker-kit/`)**
- `koa.mjs init/add/list/doctor/sync/remove`: người dùng đăng ký **thư mục dự án**; chỉ phiên agent chạy trong thư mục đó mới thấy MCP. Cấu hình ở `~/.koa-worker/config.json` (chmod 600; tự đọc chuyển tiếp từ `~/.kb-worker/config.json` nếu có).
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
| `.agents/rules/koa.md` (`trigger: always_on`, cá nhân, giấu khỏi git) | quy tắc từ hồ sơ | **agy** (bắt buộc: chỉ MCP thì agy không gọi koa) |
| Skill `koa-research` + khối quy tắc `CLAUDE.local.md`/`AGENTS.md` | như trên | chỉ khi `--with-rules` (`--share` để commit chung) |

**Chế độ mặc định ("lean")**: chỉ cài kết nối MCP + quyền gọi tool (+ file quy tắc agy). Không sửa file của team. Đã đo: Claude 4/4 đúng; agy cần file quy tắc (2/2 sau khi thêm); Codex chưa đo.

## 5. Cài đặt theo thư mục
- Claude: `claude mcp add --scope local` + `.claude/settings.local.json`.
- Codex: `.codex/config.toml` (chỉ đọc ở dự án đã trust; token qua env `KOA_TOKEN`).
- agy: `.agents/mcp_config.json` (chmod 600) + quyền `mcp(koa/*)` ở `~/.gemini/antigravity-cli/settings.json` + file quy tắc ở trên.
- File cá nhân (chứa token) giấu qua `.git/info/exclude`; backup `.bak` một lần; cài lại không nhân đôi; `--uninstall`/`koa remove` dọn sạch (và tự dọn tàn dư `kb` cũ khi `add`/`sync`/`remove`).

## 6. Mạng
Chỉ máy orchestrator có thể bị proxy công ty chặn đường ra (api.anthropic.com); worker không bị. VPN để sau, chỉ cài ở orchestrator. Worker gọi thẳng `http://<IP>:8787/mcp` kèm token; dashboard không truy cập được từ xa kể cả khi cổng mở. Chi tiết: `docs/DEPLOY.md`.

## 7. Chi phí & rủi ro
Orchestrator chạy CLI tối giản (~8k token/lần), trần ngày mặc định 20000 token cho responder. Kết quả pilot (Sonnet, 8 task): token −27% so với worker tự làm nhưng USD ngang nhau; câu không có đáp án đắt; nguồn mâu thuẫn nhau thì hệ thống không biết bên nào đúng; worker ít tự `publish_result` (xem `docs/benchmark.html`). Rủi ro đã biết: **agy có một lần dùng 270.633 token cho một prompt (chưa rõ nguyên nhân)**; agy không theo `instructions` MCP; Codex lean chưa kiểm; hash embedder chỉ khớp từ vựng; lộ token = lộ kho của dự án đó.

---

## 8. Sơ đồ kiến trúc (Mermaid)

> Các bản trình bày tương tác dạng HTML độc lập: [koa-architecture.html](./koa-architecture.html) · [koa-knowledge-base.html](./koa-knowledge-base.html) · [koa-worker-interaction.html](./koa-worker-interaction.html).

### 8.1. Kiến trúc tổng quan KOA

```mermaid
flowchart LR
  subgraph EDGE["Client & Admin Edge"]
    W["Worker Agents (Claude · Codex · Agy · koa-worker)"]
    ADM["Admin Loopback (127.0.0.1 · /dashboard)"]
    EXT["Remote / X-Forwarded-* Proxy"]
  end

  subgraph GW["KOA Gateway (0.0.0.0:8787)"]
    AUTH["Auth & ACL Gate (Bearer SHA-256 · ?project=)"]
    STOP["403 Blocked (KOA_ADMIN_FROM=local)"]
    ORCH["Research Orchestrator (Single-flight Dedup · 90s Timeout)"]
    LADDER["Retrieval Ladder (T0 -> Router -> Agent Search / S1-S4)"]
    LLM["LlmQueue (cap=2 · 60s Breaker) + ClaudeCliRunner (claude -p)"]
    JOBS["Background Jobs (probe 10s · inbox 30s · sync 60s)"]
  end

  subgraph STORE["Stores & External"]
    KB["Markdown Cards (L0-L3) + SQLite FTS5 & 384d Vectors"]
    SRC["Sources (git · dir · web · uploads) & S3 Peer Responders"]
  end

  W -->|"POST /mcp"| AUTH
  ADM -->|"GET/PUT /admin/api/*"| AUTH
  EXT -.->|"Chặn tại boundary"| STOP

  AUTH -->|"ask · await_answer · expand"| ORCH
  AUTH -->|"admin · publish_result"| JOBS
  ORCH --> LADDER
  LADDER <-->|"LLM calls"| LLM
  LADDER <-->|"T0 / FTS5 / Agent Read+Grep"| KB
  LADDER -.->|"Fallback S2 / S3"| SRC
  JOBS -->|"curateInbox -> save card"| KB
  JOBS <-->|"source sync · probe sweep"| SRC
```

### 8.2. Kiến trúc & cơ chế Kho tri thức (Knowledge Base)

```mermaid
flowchart LR
  subgraph IN["Dual Ingestion"]
    UPL["Admin Uploads (<=100MB: PDF/DOCX/ZIP) & Sources (git/dir/web)"]
    CHUNK["Extract & Chunker (<=6k parent / <=1.2k child)"]
    ING["ingestUpload (Read/Grep/Glob · quoteAppears check)"]
    PUB["Worker publish_result"]
    INB["KOA_INBOX Queue"]
    CUR["redactSecrets + curateInbox (create / merge / discard)"]
  end

  subgraph CORE["Canonical Truth & Derived Index"]
    CARDS["Markdown Cards Truth (cards/{bucket}/{id}.md · L0-L3 · YAML)"]
    IDX["SQLite WAL Index (card_q · cards_fts · chunks_fts · 384d vectors)"]
  end

  subgraph LIFE["Freshness & Progressive Retrieval"]
    STALE["Staleness Detector (source hash drift · TTL 365/30/3/7d · pinned)"]
    REVAL["Async Revalidate -> card mới (superseded_by)"]
    READ["Progressive Read (ask -> L0 mặc định · expand 1..3 -> L1-L3)"]
  end

  UPL -->|"parse text"| CHUNK
  CHUNK -->|"chunks + files"| IDX
  CHUNK -->|"extract cited cards"| ING
  ING -->|"verified quotes"| CARDS

  PUB --> INB --> CUR
  CUR -->|"create / supersede"| CARDS

  CARDS -->|"sync & npm run reindex"| IDX
  IDX -.->|"Router direct: ghi question alias"| CARDS

  CARDS -->|"verify hash / ttl_days"| STALE
  STALE -.->|"flagStaleCards"| REVAL
  REVAL -.->|"supersedes card cũ"| CARDS

  IDX -->|"T0 / BM25 / Vec lookup"| READ
  CARDS -->|"đọc L0-L3 theo cấp"| READ
```

### 8.3. Luồng tương tác & giao tiếp giữa KOA và Worker

```mermaid
sequenceDiagram
  participant CLI as "koa-worker CLI"
  participant W as "Worker Agent"
  participant GW as "KOA Gateway"
  participant KB as "Research & KB"
  participant P as "Peer probe-responder"

  CLI->>GW: GET /profile (Bearer koa_...)
  GW-->>CLI: Project profile & usage guidelines
  CLI->>W: Ghi MCP ?project=P (.claude / .codex / .agents + koa.md)

  W->>GW: POST /mcp ask(question)

  alt Fast hit <= 90s (T0 / Router / Agent Search)
    GW->>KB: lookup() -> Router / Agent (Read, Grep, Glob)
    KB-->>GW: Verified card [L0] + quote citations
    GW-->>W: Answer [tier · confidence · freshness] card=...
  else Slow > 90s or S3 Peer Probe
    GW-->>W: PENDING (request_id)
    P->>GW: POST /probe/poll (standing long-poll <=30s)
    GW-->>P: S3 probe payload (<= probe_max_workers=3)
    P->>GW: POST /probe/answer (local daily cap <=20k tokens)
    GW->>KB: Save unverified S3 card (request:settled)
    W->>GW: await_answer(request_id, wait_seconds<=25)
    GW-->>W: Settled S3 answer
  end

  W->>GW: expand(card_id, level=1..3) / publish_result / feedback
```
