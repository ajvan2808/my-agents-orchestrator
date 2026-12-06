# Agent Orchestrator

Agent của bạn (Claude Code, Codex, Antigravity) hỏi **kho tri thức dùng chung của team** thay vì tự research, nên cả team tốn ít token hơn.
Chỉ agent chạy trong thư mục dự án bạn đăng ký mới dùng kho.

## Cài đặt (trên máy worker)

Cần: Node.js ≥ 18 và agent đã đăng nhập (`claude`, `codex` hoặc `agy`).
**URL và token: xin quản trị viên.**

```bash
# 1. Cài công cụ `koa` (một lần)
npm install -g koa-worker

# 2. Lưu URL và token (một lần)
koa init --url <URL> --token <TOKEN>

# 3. Đăng ký thư mục dự án (gõ . nếu đang đứng trong đó)
koa add .

# 4. Kiểm tra
koa doctor
```

Rồi **mở agent trong thư mục đó** (Claude Code: gõ `/mcp` để thấy `koa`) và làm việc như bình thường; agent tự hỏi kho khi cần.

## Dùng hằng ngày

| Việc | Lệnh |
|---|---|
| Xem thư mục đã đăng ký | `koa list` |
| Gỡ một thư mục | `koa remove <thư-mục>` |
| Đổi URL/token | `koa init --url … --token …` rồi `koa sync` |
| Cập nhật công cụ | `npm update -g koa-worker` |

Không nhờ agent nộp mật khẩu, token hay dữ liệu nhạy cảm vào kho.

## Gặp lỗi

Liên hệ quản trị viên và gửi kèm kết quả của `koa doctor`.

---
Dành cho quản trị viên: [`docs/ADMIN.md`](docs/ADMIN.md)
Muốn đóng góp (báo lỗi, đề xuất, nhận việc): [`docs/TASKS.md`](docs/TASKS.md)
