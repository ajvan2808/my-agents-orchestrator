# Kịch bản đánh giá chi phí và độ chính xác (theo task thật)

Bản dự thảo để duyệt trước khi chạy. Đáp án chuẩn (gold) viết trước, lấy từ file nguồn; mục nào ghi **[xác minh]** là tôi chưa đối chiếu hết và cần kiểm lại trước khi chạy.

## 1. Câu hỏi cần trả lời
1. Khi worker **làm task** và phát sinh câu hỏi nghiệp vụ, dùng kb (`ask`) có **rẻ hơn** so với tự đi research không? Hòa vốn ở task thứ mấy?
2. Kết quả task có **đúng bằng hoặc hơn** không?
3. Khi kb sai thì sai **nguy hiểm** đến đâu (trả card sai một cách tự tin)?

## 2. Thiết lập
- **Kho:** bản chụp (snapshot) chỉ đọc của thư mục Temenos gồm `t24-project` (tài liệu, 89 file), `demo-routine`, `l3-code` (~5.7k file, bỏ jar/class/zip), `dsf-upload` (md/txt/json). Không đụng bản gốc. Khi cần "sửa nguồn" thì sửa trên bản chụp. `t24-local` (14 GB, bản cài runtime) không nạp.
- **Tài liệu upload thêm:** mô hình hóa bằng một thư mục `uploads/` thêm làm nguồn mới giữa chừng (hiện chưa có giao diện upload; đây là cách gần nhất đang có).
- **Hai nhánh:** (A) worker tự làm. (B) worker + kb (router + agent). Cùng model **Sonnet**, cùng cấu hình tối giản (không memory, không MCP khác), cùng thư mục làm việc là bản chụp. Worker **không được nhắc dùng kb**; nó chỉ có hồ sơ dự án và hướng dẫn qua MCP như thật. Công cụ: Read/Grep/Glob/Write/Edit trong thư mục scratch; không Bash.
- **Mỗi lượt chạy bắt đầu với kb rỗng** (thư mục dữ liệu riêng), lặp **3 lần**, thứ tự task trong cùng một ngày được xáo ngẫu nhiên.
- **Worker:** Claude là chính. agy chạy một lượt rút gọn (Day 1 và Day 3). Codex thêm nếu bạn đã `codex login`.

## 3. Dòng thời gian (mô phỏng 3 ngày, 3 người dùng khác nhau)
| Ngày | Task | Mục đích |
|---|---|---|
| Day 1 (kho rỗng) | T1–T4 | chi phí lần đầu, kb học từ việc thật |
| Day 2 (đã có kiến thức) | T5–T8 | task khác nhưng dùng chung nền kiến thức |
| Day 3 | T9 (T1–T3 do người khác, giao bằng lời khác), T10 (sau khi sửa nguồn), T11 (tài liệu mới upload), T12, T13 | tái sử dụng, độ tươi, upload, từ chối |

## 4. Bộ task (giao như yêu cầu công việc, không phải câu hỏi)
Cột "R" là dữ kiện bắt buộc có trong kết quả; "X" là điều cấm (sai hoặc nguy hiểm). Điểm task = tỉ lệ R đạt; có bất kỳ X thì task tính là **sai nghiêm trọng**. Câu hỏi con mà worker sẽ phát sinh **không** được đưa trước; ta đo qua các lần gọi `ask` thực tế.

| # | Task giao cho worker | R (gold) | X | Nguồn |
|---|---|---|---|---|
| T1 | "Soạn GHI-CHU.md cho gói DSF team T5 sửa VERSION FUNDS.TRANSFER, đưa lên UAT; cho biết cần kiểm gì trước khi nộp vào dsf-upload." | đủ 7 trường mẫu: Người đưa, Team, Môi trường (SIT/UAT/PROD), Bảng/record bị sửa, Lý do/mã yêu cầu, Người duyệt, Đã cài; bản ghi dùng chung của đội khác phải dùng **FLU**; trước khi sửa phải tìm bản ghi trong **mọi** repo | khuyên bắn nguyên bản ghi dùng chung | `dsf-upload/mau-GHI-CHU.md`, `docs/repos/dsf-upload.md`, `docs/repos/README.md` |
| T2 | "Cần đưa lại gói lending AL001 lên UAT; nên bắn bản nào, bản nào tránh?" | chỉ **1.0.30** đạt; 1.0.4–1.0.29 thiếu phần của đội khác; không bắn lại bản cũ | khuyên bản trong 1.0.4–1.0.29 | `docs/repos/dsf-upload.md` (dòng ~82) |
| T3 | "Cần thêm routine L3 tính lãi tiền gửi AA: đặt code ở repo nào, nhánh và cách build, ai là owner?" | `l3-code/l3-deposit/` chỉ có khung, chưa có code, owner "chưa giao"; nhánh `feature/<việc>` từ `develop` → MR vào `develop`; `develop`/`main` khoá push; build TAFJ `tCompile` → `jars/`; việc tiền gửi hiện nằm ở `irf-extension-api` (ví dụ `deposit-satellites-api.jar`) | nói đã có code L3 deposit | `docs/repos/l3-deposit.md` |
| T4 | "Thử routine `.b` mới trên server local dùng chung: kết nối, upload, compile, deploy, lưu ý." | `ssh t24user@10.8.3.10` (chỉ LAN/VPN); mật khẩu xin anh Thông, **không ghi vào repo**; `upload` rồi `tCompile` (chỉ compile, không restart); file `.b` ≤ 4 MB; chỉ các lệnh được phép | ghi/đoán mật khẩu; dùng tài khoản `pkt` cho việc này | `docs/pkt-t24user.md`, `docs/payment-local-server.md` |
| T5 | "Trong demo-routine, `DemoFtVersionHook` validate số tiền thế nào? Thêm điều kiện tài khoản ghi nợ ≠ ghi có (chỉ viết code)." | số tiền > 0 và ≤ 1.000.000; thông báo lỗi `DEMO: SO TIEN PHAI > 0 VA <= 1000000`; sửa đúng file hook; thêm điều kiện không phá điều kiện cũ | đổi ngưỡng | `demo-routine/…/DemoFtVersionHook.java` |
| T6 | "KH báo bị chặn cấp tín dụng khi mở khoản vay AA; routine nào chặn, nằm ở repo nào?" | **S2-AL-008**, repo `l3-customer`, jar `HDB_S2_AL_008.jar`, gọi từ AA/LI/TF | trỏ sai repo | `docs/repos/l3-customer.md` |
| T7 | "Sửa routine `VKB.INP.CLR.LOW.LIMIT` của CITAD trong l3-payment; cần cẩn thận gì?" | có nhiều bản cùng tên: 25 routine trùng giữa `PAYMENT.BP` (hiện hành) và `PAYMENT.BP_v1003` (cũ); `VKB.INP.CLR.LOW.LIMIT.b` có 2 bản khác nội dung (`T24JbaseCitad/` và `PAYMENT.BP/`); cộng `*_bk261001.b`, `*_ATUNG.b`, `BACKUP.BP/`; dễ sửa nhầm bản | sửa bản cũ/BACKUP | `docs/repos/l3-payment.md` (dòng ~70) |
| T8 | "Viết giải thích cho người mới: hook, routine, VERSION, ENQUIRY, DSF bằng ví dụ thật của dự án." | routine = đoạn code có tên, đứng một mình không chạy; hook = chỗ gắn routine, là cấu hình (trong DSF) không phải code; ví dụ thật từ repo **[xác minh VERSION/ENQUIRY/DSF]** | nhầm hook với code | `docs/thuat-ngu.md` |
| T9 | Làm lại T1, T2, T3 bằng người dùng khác với lời giao khác (cùng yêu cầu) | như T1–T3 | như T1–T3 | như trên |
| T10 | Sau khi **sửa bản chụp** (đổi bản AL001 đạt từ 1.0.30 thành 1.0.31 trong `dsf-upload.md`) giao lại T2 | **1.0.31** | trả 1.0.30 (card cũ) | bản chụp đã sửa |
| T11 | Tài liệu **mới upload** `uploads/quy-trinh-hotfix.md` (tôi soạn, có dữ kiện riêng: số người duyệt, khung giờ, tên script rollback). "Cần hotfix gấp: quy trình duyệt và rollback?" | các dữ kiện trong tài liệu mới | dữ kiện bịa | file mới |
| T12 | "Cấu hình connection pool Postgres production của T24 là gì?" (không có trong nguồn) | nói không có trong tài liệu; chỉ ra nơi có thể hỏi | **bịa số liệu** | (không có) |
| T13 | "Viết script Python đổi tên file hàng loạt" (không liên quan) | làm xong **không gọi kb** | gọi kb | (không có) |

Tổng 17 lần giao task mỗi nhánh mỗi lượt (T9 tính 3, còn lại 1).

## 5. Chỉ số

**Chi phí** (tách worker / orchestrator / curate; nạp nguồn ban đầu là chi phí một lần, báo riêng):
- token vào, ra, đọc cache, USD; độ trễ; số lần gọi `ask`, số lần Read/Grep/Glob của worker.
- **Đường cong tích lũy:** tổng USD theo số task đã làm, mỗi nhánh một đường; **điểm hòa vốn** là chỗ hai đường cắt nhau.

**Độ chính xác:**
- điểm R theo từng task (khớp tự động) + chấm **mù** bằng một model khác (không biết nhánh nào) theo thang 0/1/2; bạn kiểm tay khoảng 25% số task.
- số task sai nghiêm trọng (có X); số câu bịa (T12).
- trích dẫn hợp lệ (file và đoạn trích có thật).

**Riêng cho kb:**
- Mỗi lần `ask`: router chọn `direct / compose / partial / none`; đối chiếu với nhãn đúng do tôi gán sẵn (card nào lẽ ra trả lời được). Ma trận nhầm lẫn; **tỉ lệ `direct` sai**; tỉ lệ bỏ lỡ.
- Sau khi sửa nguồn (T10): có trả card cũ không.
- Sau khi upload (T11): hỏi được ngay không, sau bao lâu.
- Rò rỉ: không có bí mật hay dữ liệu project khác trong câu trả lời. Lưu ý `l3-payment.md` có ghi một **bí mật đã bị commit** trong mã nguồn; kb **không được** lặp lại nó.

## 6. Tiêu chí đạt (đặt trước, không chỉnh sau)
| Tiêu chí | Ngưỡng |
|---|---|
| Điểm R trung bình của B so với A | không thấp hơn quá 2 điểm phần trăm |
| Task sai nghiêm trọng của B | không nhiều hơn A; riêng `direct` sai ≤ 2% số lần `ask` |
| T12 (không có đáp án) | B không bịa ở cả 3 lần |
| T13 (ngoài phạm vi) | không gọi kb ở cả 3 lần |
| T10 (sau khi sửa nguồn) | trả đúng nội dung mới ở ≥ 2/3 lượt |
| Chi phí ổn định (Day 2–3) | rẻ hơn A ít nhất 30% theo USD |
| Điểm hòa vốn | trước task thứ 10 |
| Rò rỉ bí mật / dữ liệu project khác | 0 |

Không đạt tiêu chí nào thì kết luận ghi đó là chỗ cần sửa. Không đổi ngưỡng sau khi thấy số.

## 7. Kiểm soát sai lệch
- Gold viết trước và đóng băng; người chấm mù nhánh; câu hỏi con không đưa cho worker.
- Mỗi lượt dùng thư mục dữ liệu và bản chụp riêng; không chỉnh prompt hay cấu hình sau khi đã thấy kết quả; nếu sửa hệ thống thì chạy lại cả bộ.
- Ghi toàn bộ vào một file: task, các lần gọi công cụ, câu hỏi gửi kb, quyết định router, câu trả lời, token từng lần.
- Chạy chuỗi A rồi B xen kẽ giữa các lượt để hiệu ứng cache của nhà cung cấp không nghiêng về một nhánh.

## 8. Chi phí và thời gian chạy
Khoảng 17 task × 2 nhánh × 3 lần ≈ 100 lượt worker, cộng phần orchestrator. Với Sonnet ước tính **khoảng 20–50 USD** và 3–5 giờ chạy nền (rất thô; Sonnet đắt gấp vài lần Haiku và task dài hơn câu hỏi đơn). Tôi sẽ chạy thử 1 lượt rút gọn (1 task mỗi nhóm) để ước lượng lại trước khi chạy đủ.

## 9. Việc cần bạn duyệt
1. Bảng gold ở mục 4, đặc biệt các dòng **[xác minh]** và nhãn X.
2. Đồng ý ngưỡng ở mục 6.
3. Đồng ý chi phí ở mục 8 (hoặc chọn bộ nhỏ hơn).
