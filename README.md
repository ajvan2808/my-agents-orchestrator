# Agent Orchestrator

Agent của bạn (Claude Code, Codex, Antigravity) hỏi **kho tri thức dùng chung của team** thay vì tự research, nên cả team tốn ít token hơn.
Chỉ agent chạy trong thư mục dự án bạn đăng ký mới dùng kho.

## Cài đặt

Cần: agent đã cài và đăng nhập (`claude`, `codex` hoặc `agy`), Node.js ≥ 18, và thư mục `worker-kit/` của repo này.
**URL và token: xin quản trị viên.**

```bash
# 1. Lưu URL và token (một lần)
node worker-kit/kb.mjs init --url <URL> --token <TOKEN>

# 2. Đăng ký thư mục dự án của bạn (gõ . nếu đang đứng trong đó)
node worker-kit/kb.mjs add <THƯ-MỤC-DỰ-ÁN>

# 3. Kiểm tra
node worker-kit/kb.mjs doctor
```

Rồi **mở agent trong thư mục đó** (Claude Code: gõ `/mcp` để thấy `kb`) và làm việc như bình thường; agent tự hỏi kho khi cần.

Gỡ: `node worker-kit/kb.mjs remove <THƯ-MỤC-DỰ-ÁN>`. Đổi URL/token: chạy lại bước 1 rồi `node worker-kit/kb.mjs sync`.

Không nhờ agent nộp mật khẩu, token hay dữ liệu nhạy cảm vào kho.

## Gặp lỗi

Liên hệ quản trị viên và gửi kèm kết quả của `node worker-kit/kb.mjs doctor`.

---
Dành cho quản trị viên: [`docs/ADMIN.md`](docs/ADMIN.md)
