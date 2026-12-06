# Kế hoạch phát triển (chưa hiện thực)

> Việc cụ thể để nhận và làm (bug, cải tiến, ý tưởng) nằm ở [`TASKS.md`](TASKS.md). File này giữ định hướng và lý do.

Cập nhật 2026-12-04. Mỗi mục xuất phát từ điểm yếu đã đo trong `ADMIN.md` / `ARCHITECTURE.md` / `benchmark.html`. Lợi ích nêu dưới đây là ước lượng, chưa chạy thử.

**Vấn đề gốc:** (1) search bằng agent tốn 13–310k token mỗi lần, câu không có đáp án đắt nhất; (2) index chỉ khớp từ vựng (embedder `hash`), chưa rerank; (3) kho không tự tốt lên: worker ít `publish_result`, nguồn mâu thuẫn không phân xử được, upload trùng sinh card trùng.

## Ngắn hạn: search nhanh và rẻ hơn
1. **Đo chuẩn trước** (làm đầu tiên): chạy `BENCHMARK-SCENARIO.md`; ghi tỉ lệ T0/router/agent, token và USD mỗi câu, độ chính xác. Không có số nền thì không biết thay đổi nào giúp.
2. **Embedding thật:** chạy thử `KB_EMBEDDER=transformers:…` (đã code, chưa chạy), hiệu chỉnh ngưỡng (0.88 hiện chưa hiệu chỉnh), dùng làm tầng T1 chính.
3. **Truy xuất lai + rerank:** top 20 từ FTS5 (BM25) và vector, gộp bằng reciprocal rank fusion, rerank bằng model nhỏ, lấy top 3–5.
4. **Router chỉ nhận ứng viên đã lọc** (bước 3) thay vì danh sách gọn mọi card, để chi phí router không tăng theo kích thước kho.

## Trung hạn: kho tri thức tốt hơn
5. **Gộp card trùng, phát hiện mâu thuẫn:** khi upload/curate so với card gần nhất; gần trùng thì gộp, mâu thuẫn thì gắn cờ cho admin. Card có ngày và nguồn để ưu tiên bản mới.
6. **Học từ câu hỏi thất bại:** ghi câu agent không tìm được, admin xem danh sách mỗi tuần và bổ sung tài liệu.
7. **Tăng lượng nộp kết quả:** skill/hook nhắc worker `publish_result` cuối phiên.
8. **Dữ liệu bảng có cấu trúc:** xlsx hiện chỉ trích chuỗi, không có số; giữ cấu trúc (bảng/CSV truy vấn được).
9. **Chunker theo cú pháp:** thay regex bằng tree-sitter (chunk theo hàm/lớp).

## Dài hạn: kiến trúc và vận hành
10. **Tối ưu USD, không chỉ token:** pilot cho token −27% nhưng USD ngang nhau. Haiku cho router/gợi ý, Sonnet chỉ khi agent search cần.
11. **Cache nhiều tầng:** T0 chính xác, T1 ngữ nghĩa, router; TTL và vô hiệu theo hash nguồn.
12. **Vận hành:** cân nhắc `better-sqlite3` thay `node:sqlite` (experimental); chạy thử Linux/Windows; số liệu cache hit và token/câu hỏi lên dashboard.
13. **Bảo mật:** audit log (ai hỏi gì, khi nào), xoay token định kỳ.

## Thứ tự
1 → 2 → 3–4 trước (giải quyết thẳng điểm yếu search, kiểm chứng được bằng số); 5–7 sau vì cải thiện chất lượng kho chứ không làm search nhanh hơn.
