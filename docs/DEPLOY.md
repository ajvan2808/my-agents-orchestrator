# Triển khai

Máy Orchestrator (PC trong mạng công ty) chạy gateway. Worker (laptop) chỉ cần Claude Code (hoặc Codex/agy) + công cụ `koa` (`npm install -g koa-worker`).

## 1. Chuẩn bị máy Orchestrator

```bash
git clone <repo> /opt/agent-orchestrator && cd /opt/agent-orchestrator
npm ci
claude login                     # hoặc đặt ANTHROPIC_API_KEY trong môi trường chạy dịch vụ
npm run netcheck                 # kiểm tra egress: Anthropic API, GitHub, Hugging Face, nguồn của bạn
```

`netcheck` cho biết máy này có ra được ngoài không và gợi ý cách xử lý (proxy, CA công ty, bị chặn).

Biến môi trường chính (xem `infra/service/koa-gateway.env.example`; các biến `KB_*` cũ vẫn được đọc dự phòng):

| Biến | Ý nghĩa |
|---|---|
| `KOA_ADMIN_TOKEN` | token vào dashboard / admin API (bắt buộc nếu muốn dùng dashboard) |
| `KOA_TOKENS` | worker cố định `name:token[:p1+p2]` (tuỳ chọn; có thể tạo worker trong dashboard) |
| `KOA_HOST` / `KOA_PORT` | địa chỉ và cổng nghe. **Mặc định `0.0.0.0:8787`**: máy khác tới được, token worker là cổng duy nhất. `KOA_HOST=127.0.0.1` để chỉ máy này |
| `KOA_MODE` | `local` (mặc định, worker cùng LAN) hoặc `vps`: chạy trên cloud, dashboard hiện IP công khai (tự lấy từ metadata GCP/AWS) thay vì IP nội bộ `10.x`. Không lấy được thì đặt `KOA_PUBLIC_URL` |
| `KOA_ROOT`, `KOA_DB`, `KOA_INBOX`, `KOA_DATA` | thư mục kho card, file index, inbox, mirror nguồn |
| `KOA_GIT=1` | tự commit thay đổi card nếu `KOA_ROOT` là git repo |
| `KOA_EMBEDDER` | `hash` (mặc định) hoặc `transformers:<model>` (cần `npm i @huggingface/transformers`) |
| `KOA_CLAUDE_BIN`, `KOA_CLI_LEAN=0` | đường dẫn CLI; tắt chế độ tối giản của CLI |
| `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | proxy/CA công ty cho kết nối đi ra của gateway (web, git) |

Chạy dịch vụ: `infra/service/koa-gateway.service` (Linux) hoặc `infra/service/com.koa.gateway.plist` (macOS).
Dịch vụ phải chạy bằng user đã `claude login`.

### Proxy công ty cho kết nối đi ra
- Gateway tự dùng `HTTPS_PROXY`/`NO_PROXY` cho crawl web và `git`. Claude CLI cũng đọc các biến proxy chuẩn;
  hãy chạy `npm run netcheck` và một lần `npm run ask -- "..."` thật để xác nhận trên môi trường của bạn.
- Nếu proxy giải mã TLS, thêm `NODE_EXTRA_CA_CERTS=/đường/dẫn/ca-công-ty.pem`.
- Nhờ IT allowlist `api.anthropic.com` (và các domain nguồn) là cách sạch nhất; không cần VPN cho chiều đi ra.

## 2. Cho worker vào được (chiều đi vào)

Máy Orchestrator trong mạng công ty thường không có địa chỉ công khai. Chọn một:

| Phương án | Cách | Lưu ý |
|---|---|---|
| **A. Relay + WireGuard** (đề xuất) | VPS nhỏ chạy Caddy (`infra/relay`); Orchestrator nối **ra** relay bằng WireGuard (`infra/wireguard`) | Cần VPS. UDP 51820 phải đi ra được; nếu proxy chặn thì thử B/C/D |
| **B. Tailscale Funnel** | Cài Tailscale trên Orchestrator, `tailscale funnel 8787` | Không cần VPS; vẫn cần Tailscale chạy được qua proxy |
| **C. Cloudflare Tunnel** | `cloudflared tunnel` trỏ tới `http://127.0.0.1:8787` | Không cần VPN; hỏng nếu proxy chặn kết nối này |
| **D. IT mở đường** | Địa chỉ nội bộ/NAT chính thức tới gateway | Sạch nhất nếu IT đồng ý |
| **E. Công bố trực tiếp `IP:cổng`** (cách PIA Cowork làm; **mặc định, không cần cấu hình**) | gateway nghe mọi giao diện và in/hiển thị địa chỉ `http://<IP>:8787/mcp`; worker dùng địa chỉ đó cùng token | Worker phải tới được IP đó (cùng LAN, VPN công ty, hoặc IP công khai của server). Token đi không mã hoá trừ khi bật HTTPS. Xem mục bên dưới |

Giao thức giống nhau cho mọi phương án (HTTPS + bearer token; probe dùng long-poll ≤30 s), nên đổi phương án không phải sửa mã.

**Dashboard và admin API mặc định chỉ truy cập được trực tiếp từ chính máy chủ** (`KOA_ADMIN_FROM=local`): request nào đi qua tunnel/proxy (có header `X-Forwarded-For`, `CF-Connecting-IP`, `ngrok-trace-id`…) đều nhận 404 dù có đúng token. Đặt `KOA_ADMIN_FROM=any` chỉ khi bạn tin mạng (ví dụ LAN).

**Quan trọng:** relay chỉ chuyển tiếp `/mcp`, `/probe/*`, `/healthz`. **Không** để lộ `/dashboard` và `/admin/api`
ra Internet; vào dashboard qua đường hầm (`ssh -L 8787:10.10.0.2:8787 relay`) hoặc VPN.

> Dùng VPN để đi vòng proxy công ty có thể vi phạm chính sách bảo mật. Hãy báo IT trước (hoặc chọn phương án D).

### Phương án E: công bố trực tiếp `IP:cổng` (mặc định)

Giống PIA Cowork: không tunnel, không relay. Chạy gateway là xong:

```bash
KOA_ADMIN_TOKEN=<chuỗi-ngẫu-nhiên> npm run dev
# koa gateway  workers: other machines connect with a worker token at
#                http://192.168.1.6:8787/mcp        <- cũng hiện ở dashboard, tab Workers (địa chỉ đầu tiên là nên dùng)
```
**Chỉ cần token worker đúng là gọi được**, không có danh sách nguồn hay cấu hình mạng nào khác. Token ngẫu nhiên 192-bit, thu hồi được, mỗi người một token, chỉ cấp project cần dùng.
Dashboard và admin API luôn chỉ vào được trực tiếp từ chính máy chủ (request qua mạng hoặc proxy nhận 404 kể cả đúng token); quản trị từ xa dùng
`ssh -L 8787:127.0.0.1:8787 <máy chủ>` rồi mở `http://127.0.0.1:8787/dashboard`.

Tuỳ chọn, chỉ khi cần:

| Muốn | Cấu hình |
|---|---|
| Chỉ máy này, không cho máy khác | `KOA_HOST=127.0.0.1` |
| Mã hoá đường truyền | `KOA_TLS_CERT` và `KOA_TLS_KEY` (PEM; chứng chỉ phải có SAN trùng IP/tên worker dùng), hoặc đặt reverse proxy TLS phía trước (Caddy mẫu ở `infra/relay/Caddyfile`) |
| Địa chỉ cho worker khác địa chỉ tự phát hiện (tên miền, IP đổi do DHCP) | `KOA_PUBLIC_URL=https://koa.corp.example` |

Điểm cần nhớ:
- Không bật TLS thì token và câu trả lời đi **không mã hoá**: ổn trên mạng tin cậy, không ổn trên mạng công cộng. Gateway in một dòng ghi chú khi khởi động.
- IP do DHCP cấp có thể đổi (đã gặp ở máy phát triển). Dùng tên miền + `KOA_PUBLIC_URL`, hoặc đặt IP tĩnh; sau khi đổi, mỗi worker chạy `koa init --url … --token …` rồi `koa sync`.
- Mạng nhiều giao diện (LAN + VPN công ty `100.x`): gateway liệt kê địa chỉ theo thứ tự ưu tiên của PIA (`192.168` > `172.16/12` > `10/8` > khác) và dùng địa chỉ đầu. Địa chỉ VPN chỉ dùng được nếu chính sách VPN cho phép các máy kết nối với nhau; hãy hỏi IT.
- Đã kiểm chứng: nghe/công bố địa chỉ, worker có token đúng gọi được từ địa chỉ không phải loopback còn không token/sai token bị 401, dashboard bị ẩn khỏi mạng, HTTPS với chứng chỉ tự ký. **Chưa thử từ một máy thật khác** và chưa thử qua VPN công ty. Việc `claude`/`codex`/`agy` có tin chứng chỉ riêng hay không chưa được kiểm chứng.

### Các bước phương án A
1. Relay: `wg genkey | tee relay.key | wg pubkey > relay.pub`; điền `infra/wireguard/relay.conf.example` → `/etc/wireguard/wg0.conf`; `wg-quick up wg0`.
2. Orchestrator: tương tự với `orchestrator.conf.example` (chỉ route subnet `10.10.0.1/32`, không đổi route mặc định); `wg-quick up wg0`.
3. Orchestrator: `KOA_HOST=10.10.0.2`, khởi động gateway.
4. Relay: sửa domain trong `infra/relay/Caddyfile`, `docker compose -f docker-compose.relay.yml up -d`.
5. Kiểm tra từ máy bất kỳ: `npm run netcheck -- --relay https://koa.example.com --token <worker-token> --hold 30`
   (kiểm tra `/healthz` và việc long-poll 30 s có bị proxy/LB cắt không).

## 3. Cài worker

Tạo worker trong dashboard (Workers → Tạo token; ô "Projects" là các project được dùng; trang hiện sẵn các lệnh `npm install -g koa-worker` và `koa`). Trên laptop (chi tiết: `docs/SETUP.md` Phần B):

```bash
npm install -g koa-worker
koa init --url https://koa.example.com/mcp --token <token>
koa add ~/work/billing --project billing --topic "<phạm vi>" --agent claude   # claude | codex | agy | auto
koa doctor                                                                      # kiểm tra gateway/token/quyền project qua relay
# tuỳ chọn, cho Orchestrator hỏi ngược laptop này (S3)
node "$(npm root -g)/koa-worker/probe-responder.mjs" --agent claude --url https://koa.example.com --token <token> --cwd ~/notes --daily-cap-tokens 20000
```

## 4. Vận hành
- **Nguồn (S2):** Dashboard → Sources. Repo `git` được clone vào `KOA_DATA/mirrors`; `dir` đọc trực tiếp; `web` crawl theo allowlist và robots.txt.
  Gateway sẽ gọi tới URL do admin cấu hình, kể cả địa chỉ nội bộ: chỉ admin mới được thêm nguồn.
- **Chất lượng tri thức:** card từ worker/probe/S4 có confidence thấp và nhãn "chưa kiểm chứng"; sửa/ghim/lưu trữ trong Dashboard → Cards.
- **Sao lưu:** `KOA_ROOT` (card, nên là git repo, `KOA_GIT=1`) là nguồn sự thật. `KOA_DB` dựng lại được bằng `npm run reindex` (nguồn S2 cần sync lại).
- **Hạn mức LLM:** khi chạm giới hạn, gateway tạm dừng gọi CLI ~60 s và trả `pending`; cache/card vẫn phục vụ bình thường.



| Phương án | Region | Ổ đĩa | Chi phí/tháng (ước tính) | Credit $10 trả đủ không? |
|---|---|---|---|---|
| **A. Miễn phí hoàn toàn** | Mỹ (`us-central1`, `us-west1`, `us-east1`) | 10GB **pd-standard** (HDD) | **$0**, nằm trong Free Tier | Còn nguyên credit |
| **B. Mỹ + SSD** | Mỹ (như trên) | 10GB **pd-balanced** (SSD) | **~$1** (máy miễn phí, chỉ trả tiền ổ đĩa) | Dư ~$9 |
| **C. Singapore + SSD** | `asia-southeast1` | 10GB pd-balanced | ~$7,54 (máy) + $1,10 (ổ đĩa) ≈ **$8,6** | Vừa đủ, nhưng xem lưu ý về IP |