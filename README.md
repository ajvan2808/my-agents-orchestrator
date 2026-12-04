# Agent Orchestrator

Agent của bạn (Claude Code, Codex, Antigravity) hỏi **kho tri thức dùng chung của team** thay vì tự research, nên cả team tốn ít token hơn.
Chỉ agent chạy trong thư mục dự án bạn đăng ký mới dùng kho.

## Cài đặt (trên máy worker)

Cần: Node.js ≥ 18 và agent đã đăng nhập (`claude`, `codex` hoặc `agy`).
**URL và token: xin quản trị viên.**

```bash
# 1. Cài công cụ `kb` (một lần)
npm install -g https://github.com/nhantran1245/my-agents-orchestrator/releases/latest/download/agent-kb-worker.tgz

# 2. Lưu URL và token (một lần)
kb init --url <URL> --token <TOKEN>

# 3. Đăng ký thư mục dự án (gõ . nếu đang đứng trong đó)
kb add .

# 4. Kiểm tra
kb doctor
```

Rồi **mở agent trong thư mục đó** (Claude Code: gõ `/mcp` để thấy `kb`) và làm việc như bình thường; agent tự hỏi kho khi cần.

## Dùng hằng ngày

| Việc | Lệnh |
|---|---|
| Xem thư mục đã đăng ký | `kb list` |
| Gỡ một thư mục | `kb remove <thư-mục>` |
| Đổi URL/token | `kb init --url … --token …` rồi `kb sync` |
| Cập nhật công cụ | chạy lại lệnh cài ở bước 1 |

Không nhờ agent nộp mật khẩu, token hay dữ liệu nhạy cảm vào kho.

## Gặp lỗi

Liên hệ quản trị viên và gửi kèm kết quả của `kb doctor`.

---
Dành cho quản trị viên: [`docs/ADMIN.md`](docs/ADMIN.md)
