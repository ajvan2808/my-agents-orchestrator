# Agent Orchestrator: dùng kho tri thức của team trong agent của bạn

Agent của bạn (Claude Code, Codex, Antigravity) hỏi một **kho tri thức dùng chung của team** thay vì tự research.
Chưa có trong kho thì Orchestrator tìm hiểu **một lần** rồi lưu lại, người sau hỏi là có ngay, nên cả team tốn ít token hơn.

Chỉ agent chạy **trong thư mục dự án bạn đăng ký** mới dùng kho. Mọi nơi khác không đổi gì.

## Cần chuẩn bị
1. Một agent đã cài và đăng nhập: `claude`, `codex` hoặc `agy`.
2. Node.js ≥ 18 (`node -v`) và thư mục **`worker-kit/`** của repo này (clone repo hoặc chép riêng thư mục đó; không cần `npm install`).
3. **URL và token: xin quản trị viên** (người chạy máy Orchestrator). Họ tạo token riêng cho bạn trong dashboard và gửi kèm URL.
   - **URL** là địa chỉ của Orchestrator, dạng `http://192.168.1.6:8787/mcp` (không phải đường dẫn thư mục).
   - **Token** bắt đầu bằng `kbw_`, là mật khẩu riêng của bạn. Đừng chia sẻ.
   - Máy bạn phải tới được máy Orchestrator (cùng mạng nội bộ hoặc VPN).

## Cài đặt (hai lệnh)

**1. Lưu URL và token (một lần):**
```bash
node worker-kit/kb.mjs init --url <URL> --token <TOKEN>
```

**2. Đăng ký thư mục dự án (lặp lại cho mỗi dự án):**
```bash
node worker-kit/kb.mjs add <THƯ-MỤC-DỰ-ÁN>
```
`<THƯ-MỤC-DỰ-ÁN>` là thư mục trên máy bạn nơi bạn mở agent để làm dự án này. Gõ `.` nếu đang đứng trong đó, hoặc dùng đường dẫn đầy đủ (`pwd` để xem) hay `~/work/billing`. Lệnh tự nhận agent có trên máy và cài kết nối cho thư mục đó; file chứa token được giấu khỏi git.

## Kiểm tra và dùng
```bash
node worker-kit/kb.mjs doctor      # kiểm tra kết nối, token, từng thư mục
node worker-kit/kb.mjs list        # các thư mục đang dùng kho
```
Rồi **mở agent trong thư mục đó** (khởi động lại nếu đang mở). Claude Code: gõ `/mcp` để thấy `kb`. Hỏi thử một câu về dự án; agent sẽ tự gọi `ask` và câu trả lời có nhãn như bảng dưới. Từ đó dùng agent như bình thường.

| Nhãn trong câu trả lời | Nghĩa là |
|---|---|
| `T0` / `S1` / `S2` | lấy từ kho hoặc tài liệu của team, dùng được. Dòng "Tái sử dụng" cho biết kho đã có sẵn hay vừa tìm mới |
| `stale` | có thể đã cũ, đang được làm mới |
| `S3` / `S4`, "CHƯA ĐƯỢC KIỂM CHỨNG" | gợi ý từ đồng nghiệp hoặc kiến thức nền; kiểm chứng trước khi dựa vào |
| "CHƯA ĐỦ" | kho chỉ trả lời được một phần; dùng phần đó và tự tìm nốt phần thiếu |
| `ĐANG XỬ LÝ` | đang research; agent sẽ lấy kết quả sau |
| `KHÔNG CÓ câu trả lời` | kho chưa có; agent tự tìm hiểu rồi nộp lại cho kho |

**Quan trọng:** không nhờ agent nộp mật khẩu, token, dữ liệu khách hàng hay thông tin nhạy cảm vào kho, và đừng đưa chúng vào câu hỏi (câu hỏi có thể được chuyển cho đồng nghiệp).

## Quản lý
| Việc | Lệnh |
|---|---|
| Đổi tên project / thêm agent khác cho thư mục | `node worker-kit/kb.mjs add <thư mục> [--project <tên>] [--agent codex]` (chạy lại là cập nhật, không bị trùng) |
| Gỡ một thư mục | `node worker-kit/kb.mjs remove <thư mục>` (trả file về nguyên trạng) |
| Đổi URL hoặc token | `node worker-kit/kb.mjs init --url … --token …` rồi `node worker-kit/kb.mjs sync` |
| Có gì đó hỏng | `node worker-kit/kb.mjs doctor`, rồi `sync` |

## Gặp lỗi?
| Triệu chứng | Cách xử lý |
|---|---|
| Agent không thấy `kb` | bạn có đang mở agent **trong** thư mục đã đăng ký không? (`list`); rồi `doctor` và khởi động lại agent |
| Token sai (401) | xin quản trị token mới, `init` lại, rồi `sync` |
| Không có quyền với project (403), hoặc câu hỏi nào cũng "không có" | token chưa được gán project của dự án: nhờ quản trị tạo lại token với project đúng |
| Codex báo 401 hoặc không thấy `kb` | mở Codex trong thư mục và chọn tin cậy (trust); đặt `export KB_TOKEN=<TOKEN>` trong shell (`~/.zshrc`) |
| agy báo thiếu quyền `mcp` | `node worker-kit/kb.mjs sync` |
| `add` từ chối "thư mục home" | chọn thư mục của một dự án cụ thể, không phải `~` hay `/` |

Đã thử đầu cuối với Claude Code và agy trên macOS. Codex đã thử phần cài đặt; việc gọi kho bằng Codex chưa kiểm chứng. Linux/Windows chưa thử. Nếu gặp lỗi, hãy báo lại.

## Tài liệu khác
- **Quản trị viên** (dựng máy Orchestrator, tạo token, tải tài liệu lên kho): [`docs/ADMIN.md`](docs/ADMIN.md)
- Cài đặt chi tiết cho worker (nhiều agent, tùy chọn nâng cao, gỡ cài đặt): [`docs/SETUP.md`](docs/SETUP.md) Phần B
- Kiến trúc: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
