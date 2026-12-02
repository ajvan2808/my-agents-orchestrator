---
name: kb-research
description: {{DESCRIPTION}}
---

# Tra cứu qua kho tri thức (MCP `kb`)

**Phạm vi của kho này: {{SCOPE}}.**

Kho chứa kết quả research đã làm trước đó trong phạm vi này, và Orchestrator có thể research thay bạn
(từ tri thức nội bộ, repo/tài liệu đã nạp, đồng nghiệp, hoặc kiến thức nền). Hỏi kho **trước** để khỏi tốn token.

## Khi nào dùng, khi nào KHÔNG

- **Dùng** khi câu hỏi hoặc việc đang làm thuộc phạm vi trên và cần thông tin mà bạn chưa có trong ngữ cảnh.
- **KHÔNG dùng** cho câu hỏi chung không liên quan tới phạm vi (cú pháp ngôn ngữ, thư viện công khai, việc vặt, trò chuyện).
  Với những việc đó hãy làm bình thường, đừng gọi kb: không phải prompt nào cũng đi qua kho.
- Nếu không chắc có thuộc phạm vi hay không, cứ làm bình thường; chỉ hỏi kho khi cần tri thức đặc thù của phạm vi này.

## Quy trình (khi thuộc phạm vi)

1. **Hỏi trước.** Gọi `ask` với MỘT câu hỏi rõ ràng, tự đủ ngữ cảnh (nêu tên hệ thống/thành phần/phiên bản cụ thể).
   - Mặc định `depth=0` (đáp án ngắn). Chỉ tăng `depth` hoặc gọi `expand(card_id, level)` khi đáp án ngắn chưa đủ.
2. **Đọc nhãn trả về.**
   - `T0`/`T1`/`S1`/`S2` + `fresh`: dùng được ngay, dẫn nguồn khi cần.
   - `stale`: có thể đã cũ (đang được làm mới nền); kiểm chứng nhanh nếu việc quan trọng.
   - `S3`/`S4`, `origin` là `worker_probe`/`model_knowledge`/`web`, hoặc dòng "CHƯA ĐƯỢC KIỂM CHỨNG":
     coi là gợi ý, không phải sự thật đã xác nhận; kiểm chứng trước khi dựa vào cho việc quan trọng.
   - **`ĐANG XỬ LÝ (request_id=N)`**: Orchestrator còn đang research hoặc đã hỏi đồng nghiệp. Làm tiếp phần việc khác
     rồi gọi `await_answer(request_id=N, wait_seconds=20)`. Đừng tự bắt đầu research cùng chủ đề trong lúc chờ.
   - `KHÔNG CÓ câu trả lời`: tự tìm hiểu (nếu có công cụ), rồi làm bước 4.
3. **Không tự research thay kho** những thứ kho có thể trả lời. Chỉ tự đọc code/tài liệu cục bộ khi câu hỏi gắn trực tiếp
   với file đang làm.
4. **Nộp lại sau khi xong.** Khi có kết luận đã kiểm chứng thuộc phạm vi này và người khác có thể cần, gọi
   `publish_result(question, result, sources)`:
   - `question`: câu hỏi mà kết luận trả lời, viết như người khác sẽ hỏi.
   - `result`: kết luận ngắn gọn, đủ ý, nêu điều kiện/giới hạn.
   - **Tuyệt đối không nộp** secret, token, dữ liệu cá nhân/khách hàng, nội dung không được phép chia sẻ.
     (Hệ thống có lọc secret tự động nhưng đừng dựa vào đó.)
5. **Phản hồi.** Nếu đáp án giúp ích hoặc sai/lỗi thời, gọi `feedback(request_id, useful, note)`.

## Mẹo hỏi tốt

- Một câu hỏi = một ý. Tách câu hỏi ghép thành nhiều lần `ask`.
- Viết cụ thể: "Rate limit của API X gói free là bao nhiêu?" thay vì "API X thế nào?".
- Không nhét nội dung nhạy cảm vào câu hỏi: câu hỏi có thể được chuyển cho đồng nghiệp (S3).
