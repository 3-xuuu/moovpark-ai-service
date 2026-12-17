# Giao việc cho dev AI: dịch vụ sinh bài tự động (`moovpark-ai-service`)

Ngày: 16/12/2026. Mục tiêu: trung tâm chọn môn, điền thông số khoá, hệ thống tự sinh ra khoá hoàn chỉnh (bài, hình, đề, đáp án, dự án mẫu) và nhập vào hệ thống. Có thể dịch sang ngôn ngữ khác.

Tài liệu mẫu (đã làm tay cho khoá Scratch 3.0, dùng làm chuẩn): thư mục `output/moov-app-viet-lai-giao-trinh-2026-12-15/`.

**Tiến độ (kiểm code `main` ngày 17/12, commit `3ef01b0`):**
- Đã có, không làm lại: course builder bước 1 cho Scratch 3 (A1, A2, A3; chỉ chạy bằng CLI `npm run course:build` / `course:check`, chưa có endpoint), đọc nguồn bằng OCR (A12), sinh `BLOCK_STAGE` và `BLOCK_JR`, dịch bài dự án, gợi ý đủ các loại bài, Buddy (cả ảnh chụp), Parent Pulse, TTS.
- Chưa làm: A4 đến A11 (trừ A12), nghiệm thu A3, các bổ sung đa ngôn ngữ ghi trong A1, A6, A7, A9 và mục 4, mục 8.
- Hướng đã chốt 17/12: khoá bán cho nhiều ngôn ngữ (en, es, zh, fr…), nên mọi ảnh và chữ phải dựng lại được theo ngôn ngữ, không làm tay từng ngôn ngữ.

---

## 0. Nguyên tắc chung

1. **Đầu ra là JSON theo schema**, không phải văn bản tự do. Mọi bước sau đọc JSON.
2. **Không đóng chữ vào ảnh.** Lưu nguồn của ảnh (DSL, lớp chữ). Ảnh dựng theo ngôn ngữ khi cần.
3. **Sinh xong phải kiểm tra bằng code.** Lỗi thì sinh lại, có giới hạn số lần thử.
4. **AI không tự quyết đáp án khi code tính được** (toán).
5. **Chỗ AI không chắc thì ghi `[CẦN KIỂM TRA: lý do]`**, không đoán. Bài còn thẻ này không được xuất bản.
6. Bài sinh ra luôn ở trạng thái **nháp**. Giáo viên duyệt mới xuất bản.

---

## 1. Danh sách việc

### A1. Pipeline sinh bài
- Đầu vào: Khối 1 (thông số khoá, xem mẫu `KHOI1-scratch3.md`), môn học, ngôn ngữ.
- Ghép prompt = prompt chung + gói riêng của môn + Khối 1.
- Chạy theo thứ tự: dàn bài khoá → từng chặng → từng bài → bài kiểm tra chặng → đề chứng chỉ.
- Mỗi bài biết "đã dạy gì ở các bài trước" (danh sách khái niệm cộng dồn).
- Đầu ra: JSON theo schema (xem mục 2).
- **Nghiệm thu:** chạy được khoá mẫu Scratch 3.0 từ Khối 1, ra đủ 18–20 bài, 4 chặng, JSON hợp lệ.
- **Bổ sung 17/12:**
  - Đưa `course:build` thành endpoint chạy nền (xem A11), không chỉ CLI.
  - Đầu vào có `locale` nguồn.
  - Ảnh trong schema (`src/course-build/schema.ts`) không được chứa chữ: giá trị chữ trong ô khối, `caption`, mô tả ảnh sân khấu chuyển thành khoá `$t(...)`, chữ thật nằm trong `strings.<lang>.json` của khoá học.
  - Mở rộng ngoài Scratch 3: Scratch Jr, App Inventor (gói prompt, bảng khối, luật kiểm riêng mỗi công cụ).

### A2. Prompt chung và prompt riêng từng môn
- Prompt chung: khung Khoá → Chặng → Bài và 4 luật dùng cho mọi môn:
  - Luật 1: không hỏi thứ chưa dạy.
  - Luật 3: không nhảy bậc (tối đa 2 khái niệm mới mỗi bài, khoá nhỏ tuổi tối đa 1; khái niệm khó tách thành bài giới thiệu → bài luyện → dự án).
  - Luật 5: không hứa quá.
  - Luật 6: nhất quán.
- Prompt riêng từng môn: luật 4 "đúng sự thật" viết theo môn (xem bảng mục 3).
- Mẫu: `PROMPT.md` (bản cho lập trình).
- **Nghiệm thu:** prompt lưu thành file riêng (không nhúng cứng trong code), có phiên bản.

### A3. Bộ kiểm tra tự động sau khi sinh
Kiểm tra bằng code, không bằng AI:
- Câu hỏi, đề kiểm tra chặng N, đề chứng chỉ chỉ dùng khái niệm/khối có trong mục "khái niệm mới" của bài chính từ chặng 1 đến N. Mục "Thử thách mở rộng" không được tính là đã dạy.
- Mỗi bài không vượt số khái niệm mới tối đa. Mỗi bài dùng lại ít nhất 1 khái niệm của bài trước.
- Mọi chỗ bắt buộc có hình đều có khung hình.
- Đáp án khớp số trong bước hướng dẫn.
- Không còn thẻ `[CẦN KIỂM TRA]` khi xuất bản.
- Lỗi thì trả danh sách lỗi cụ thể và sinh lại phần bị lỗi. Giới hạn 3 lần thử.
- **Nghiệm thu:** chạy trên khoá Scratch 3.0 cũ thì phát hiện lại được đúng các lỗi đã ghi trong `KHOI1-scratch3.md` ("LỖI PHẢI SỬA", 5 mục). Trạng thái 17/12: bộ kiểm đã có (`src/course-build/check.ts`), nghiệm thu này chưa chạy.

### A4. Bộ giải đáp án bằng code (môn Toán)
- AI chỉ sinh đề (dạng JSON có tham số). Code giải ra đáp án và các đáp án nhiễu hợp lý.
- Hỗ trợ trước: 4 phép tính, phân số, đo lường, hình học cơ bản.
- **Nghiệm thu:** 100 đề ngẫu nhiên, đáp án code khớp bộ đáp án kiểm tra tay.

### A5. Bộ lọc từ vựng (môn Tiếng Anh)
- Đầu vào: danh sách từ và cấu trúc ngữ pháp đã dạy (cộng dồn theo bài).
- Cảnh báo/ép sinh lại nếu bài, câu hỏi, đề dùng từ ngoài danh sách.
- **Nghiệm thu:** cho một bài mẫu cố ý chèn từ lạ, bộ lọc phát hiện đủ.

### A6. Dịch vụ dựng ảnh ghép khối từ DSL
- Mã sẵn có: `anh/blocklib.js`, `anh/render.mjs`, hướng dẫn `anh/HUONG-DAN-DSL.md`. Cần "Sân khấu Khối" chạy ở `localhost:8765`.
- Đóng thành dịch vụ: nhận DSL + `locale` → trả PNG.
- DSL **không chứa chữ**, chỉ opcode và giá trị. Nhãn khối lấy từ bảng ngôn ngữ (`vi.json`, `en.json`).
- Có cache theo (hash DSL, locale).
- **Nghiệm thu:** cùng một DSL ra ảnh `vi` và `en` đúng chữ trên khối; 50 ảnh một lần chạy không lỗi.
- **Bổ sung 17/12:**
  - Nhãn khối lấy từ bản dịch có sẵn của Scratch cho từng ngôn ngữ, không dịch tay. Cần kiểm gói Sân khấu Khối đang ghim (`web/stage.lock.json` của moov-app) có đủ locale cần bán.
  - Bảng `src/course-build/labels.ts` hiện chỉ có `vi` và `en`, chép tay từ moov-app: đổi thành nhiều ngôn ngữ, sinh tự động từ cùng một nguồn với moov-app.
  - Giá trị chữ trong ô khối lấy từ `strings.<lang>.json` (xem A1).
  - Ảnh kết quả trên sân khấu (`kind: stage`): khuôn SVG không có chữ cứng; bóng nói là lớp chữ dựng theo ngôn ngữ; phông chữ có CJK (ví dụ Noto Sans) cho zh, ja, ko.
  - Phương án thay thế, chủ dự án chọn sớm: moov-app thêm khối nội dung `BLOCKS` vẽ khối trực tiếp trên web theo ngôn ngữ học viên. Nếu chọn hướng này, A6 chỉ còn cần cho xuất ảnh tĩnh (PDF, tài liệu in).

### A7. Chụp ảnh giao diện tự động theo ngôn ngữ
**Hoãn (17/12):** chỉ cần cho khoá dạy dùng phần mềm (ví dụ khoá lập trình làm tay như Scratch 3.0). Sinh khoá từ file giáo trình dùng ảnh trong file (A13), không cần ảnh giao diện.
- Playwright, kịch bản chụp khai báo trong JSON (đi tới màn nào, bấm gì, chụp vùng nào).
- Chạy lại cho từng `locale`.
- **Nghiệm thu:** cùng kịch bản chụp được bộ ảnh `vi` và `en`.
- **Bổ sung 17/12:** chạy được cho mọi `locale` giao diện moov-app hỗ trợ (hiện chỉ `vi`, `en`; moov-app mở thêm ngôn ngữ ở phía mình). Giữ số chú thích trên ảnh giống nhau ở mọi ngôn ngữ.

### A8. Sinh dự án mẫu `.sb3` và rubric chấm
- Sinh `.sb3` đúng cho từng bài (mẫu hiện có toàn trống, B14 trùng B15: không làm lại như vậy).
- Rubric chấm dùng opcode thật, khớp `Sb3Inspector` (+ `ActivityScorer`) của backend.
- Kiểm tra: mở được bằng Sân khấu Khối, đủ nhân vật, `requiredSprites` không trống.
- **Nghiệm thu:** nạp thử vào bộ chấm, đáp án mẫu của bài đạt điểm tối đa.

### A9. Dịch nội dung sang ngôn ngữ khác
- Dịch **chữ**, không sinh lại hình. Hình dựng lại theo A6, A7.
- Tên khối dịch theo bảng chuẩn, không để AI tự dịch.
- Kiểm tra sau dịch: số khung hình, số câu hỏi, đáp án đúng giữ nguyên; không mất thẻ.
- **Nghiệm thu:** dịch bài mẫu vi → en, cấu trúc JSON giống hệt, chỉ khác chữ.
- **Bổ sung 17/12:**
  - `POST /api/moov-app/activities/translate` và `/texts/translate` nhận thêm bảng thuật ngữ (glossary): nhãn khối của ngôn ngữ đích và `strings.<lang>.json` của ảnh. Bản dịch phải dùng đúng chữ trong bảng, để chữ trong bài khớp chữ trên khối và trong ảnh. Kiểm 17/12: hai endpoint này chưa nhận glossary.
  - Dịch `strings.<lang>.json` trong cùng job, theo lô (giống cách moov-app dịch tên khoá, chương, bài: 40 ô mỗi lượt).
  - Kiểm bằng code sau dịch: cấu trúc JSON y hệt, số khung hình, số câu, đáp án đúng giữ nguyên, không mất thẻ.

### A10. API nhập bài vào hệ thống trung tâm
- Thay cho công cụ làm tay `nhap/api.py`, `nhap/up_images.py`, `nhap/khoa.py`.
- Nhập khoá, chặng, bài, ảnh, dự án mẫu, đề. Chạy lại được (idempotent), có chế độ nháp.
- Ảnh nhập theo `locale` (mỗi ảnh một bản cho từng ngôn ngữ, cùng `sourceId`). Cần moov-app có chỗ lưu ảnh theo ngôn ngữ trước (xem mục 8).
- Không ghi mật khẩu vào tài liệu hay log.
- **Nghiệm thu:** nhập khoá mẫu vào môi trường thử, mở ra đủ như bản làm tay.

### A11. Hàng đợi, hạn mức, log
- Chạy nền, có hàng đợi, thử lại khi lỗi, hạn mức số lần gọi model theo trung tâm.
- Log từng bước (prompt, kết quả, lỗi kiểm tra) để xem lại. Không ghi khoá API.
- Báo tiến độ (đã sinh bao nhiêu bài).

---

## 2. Schema JSON đầu ra (khung tối thiểu, dev AI hoàn thiện)

```
Khoá: { môn, ngôn ngữ, chặng[] }
Chặng: { tên, bài[], bàiKiểmTra }
Bài: {
  khaiNiemMoi[],            // tên khối/khái niệm (có nhãn theo locale)
  lyThuyet,
  buoc[],                   // các bước thực hành
  hinh[]: { id, loai, noiDung, nguon (DSL | kịch bản chụp | lớp chữ) },
  baiTap[]: { dang, cauHoi, dapAn, dapAnNhieu[] },
  thuThachMoRong[],         // gắn nhãn "Tuỳ chọn – không có trong bài kiểm tra"
  duAnMau,                  // tham chiếu .sb3 (nếu có)
  rubric,
  canKiemTra[]              // các thẻ [CẦN KIỂM TRA]
}
```

---

## 3. Phần riêng từng môn

| Môn | Luật 4 ("đúng sự thật") | Đầu vào riêng (do chủ dự án cung cấp) | Hình |
|---|---|---|---|
| Lập trình | Chỉ dùng khối, âm thanh, nhân vật có thật trong công cụ của Moov App | Danh mục khối (`OPCODE-scratch3.md`), bảng nhãn `vi.json`/`en.json`, mô tả công cụ (`BOI-CANH.md`) | DSL (A6), ảnh giao diện (A7) |
| Toán | Đáp án do code tính (A4) | Chuẩn kiến thức theo lớp | SVG hình học, biểu đồ |
| Tiếng Anh | Chỉ dùng từ/cấu trúc đã dạy (A5) | Danh sách từ và ngữ pháp theo trình độ | Flashcard (lớp chữ riêng) |
| STEAM | Thí nghiệm làm được thật, an toàn theo tuổi | Danh sách vật tư, thí nghiệm | Khung hình để đội chụp ảnh thật |

Dev AI dựng **gói riêng theo thư mục** để thêm môn mới mà không sửa lõi:
```
gói-ngữ-cảnh/
  chung/        luật 1,3,5,6 + schema + khung bài
  lap-trinh/
  toan/
  tieng-anh/
  steam/
```
Làm `chung/` và `lap-trinh/` trước. Ba môn còn lại chờ chủ dự án chốt đầu vào.

---

## 4. Hình ảnh và đa ngôn ngữ (bắt buộc)

- Không đóng chữ vào ảnh. Mỗi ảnh lưu `locale` và `sourceId` (DSL hoặc lớp chữ).
- Đường dẫn ảnh theo ngôn ngữ, ví dụ `.../en/9.5.png`. Giao diện lấy ảnh theo ngôn ngữ đang chọn, thiếu thì lùi về `en`.
- Ảnh AI vẽ: yêu cầu **không có chữ**; chữ thêm bằng lớp riêng (SVG `<text>` hoặc HTML).
- Ảnh kết quả trên sân khấu thường không có chữ, dùng chung.
- Bảng nhãn khối mỗi ngôn ngữ phải đủ (hiện `vi.json` thiếu khoảng 50 nhãn, xem `OPCODE-scratch3.md`).
- Chữ trong ảnh (giá trị ô khối, bóng nói, chú thích) nằm ở `strings.<lang>.json`, dịch cùng job dịch khoá và dùng làm bảng thuật ngữ (A9).
- Ảnh giao diện chụp lại theo từng ngôn ngữ (A7); nên giảm số ảnh giao diện, chỉ giữ ở bước dễ lạc.

---

## 5. Thứ tự đề nghị

1. A2 + schema (mục 2) + A3: định nghĩa "bài đúng".
2. A1: pipeline chạy được cho Lập trình.
3. A6, A7: hình.
4. A8, A10: dự án mẫu và nhập hệ thống.
5. A9: dịch.
6. A4, A5 (Toán, Tiếng Anh) khi chủ dự án chốt chuẩn.
7. A11 làm song song từ bước 2.

---

## 6. Bên chủ dự án làm (dev AI không làm)

- Điền Khối 1 cho từng khoá.
- Chốt chuẩn kiến thức Toán, từ vựng Tiếng Anh, danh sách thí nghiệm STEAM.
- Giáo viên duyệt bài sinh ra (đáp án nhiễu, thí nghiệm, phát âm) trước khi xuất bản.
- Người bản ngữ duyệt bản dịch.
- Ảnh chụp thật và ghi âm (nếu không dùng TTS).
- Cấp key model và ngân sách chạy AI.

---

## 7. Việc còn tồn của khoá Scratch 3.0 (dev AI cần biết, không chặn)

- Giáo viên duyệt ≥9 đáp án nhiễu do AI bịa.
- Rubric thực hành chặng 2 (`control_repeat`, `requiredSprites` trống).
- Dự án mẫu `.sb3` toàn trống (B14 = B15).
- Hình xấp xỉ: 16.15, 16.16, 16.17, 19.2, 19.3, 19.13, 20.8, 20.11.
- 50 nhãn khối thiếu ở `vi.json`.

---

## 8. Việc còn treo và phụ thuộc (cập nhật 17/12)

- Chấm phát âm: `pronunciation/warrant` và `pronunciation/feedback` trả 503 `PRONUNCIATION_NOT_CONFIGURED` vì chưa có key Alibaba; hợp đồng với moov-app chưa thống nhất (xem `moov-app/docs/AI_SERVICE_YEU_CAU_BUDDY_ANH_VA_PHAT_AM.md`).
- Lỗi L1 đến L7 và mục 8.4 (dịch câu ngắn cho Sân khấu Khối và khối `Translator`) trong `moov-app/docs/AI_SERVICE_YEU_CAU_SINH_BAI_VA_HINT.md`: chưa kiểm lại ngày 17/12.
- Phía moov-app phải làm trước A6, A7, A9, A10:
  - Lưu và phát ảnh theo ngôn ngữ, thiếu bản dịch thì lùi về ảnh gốc. Hiện khối ảnh chỉ có `mediaId` và `alt`, bản dịch không đổi được ảnh.
  - Mở danh sách ngôn ngữ giao diện (hiện `locales = ['vi', 'en']`) cho es, zh, fr và các ngôn ngữ khác.
  - Bù khoảng 50 nhãn khối còn thiếu ở `vi.json` và `en.json`.
  - Nếu chọn khối `BLOCKS` vẽ trực tiếp (xem A6), làm thử trên một bài trước.

---

## 9. Sinh trọn một khoá như Scratch 3.0 từ file giáo trình (tóm tắt 17/12)

Mục tiêu: trung tâm (lập trình, Toán, Tiếng Anh, STEAM…) tải file giáo trình lên Studio, điền Khối 1, hệ thống sinh ra khoá NHÁP đủ như khoá Scratch 3.0 làm tay; giáo viên chỉ còn duyệt.

### 9.1. Một khoá "đủ như Scratch 3.0" gồm
- 4 chặng, mỗi chặng 5 bài chính + 1 bài "Thực hành chặng N" + 1 "Thử thách chặng N" (15 câu, bốc 10 hay 12).
- Mỗi bài chính: lý thuyết (câu chuyện, mục tiêu, các bước có hình, thử thách mở rộng, ghi chú phụ huynh), bài thực hành hoặc dự án, 3 câu hỏi nhanh.
- Chặng cuối: Thi thử 1, Thi thử 2, Thi chứng chỉ (lý thuyết bốc từ ngân hàng + phần thực hành), Dự án tốt nghiệp (rubric 4 tiêu chí × 25 điểm).
- Hình ở mọi bước cần hình; đáp án đã kiểm; dự án mẫu và rubric chấm tự động (môn lập trình).
- Giới hạn của moov-app phải tôn trọng: tối đa 500 bài tập mỗi khoá, 50 bài tập mỗi bài học; đáp án MCQ không trùng nhau sau khi chuẩn hoá khoảng trắng; rubric tối đa 20 khối, 10 sự kiện, 10 nhân vật; FILL_BLANK, MATCH, ORDER không có ô ảnh (hình đặt ở thẻ lý thuyết đứng trước).

### 9.2. Việc bên AI còn phải làm (ngoài những gì đã có ở mục Tiến độ)
1. **Course builder thành dịch vụ cho Studio** (gộp A1, A11): endpoint chạy nền nhận file nguồn (qua `sources/extract`) + Khối 1 + môn + ngôn ngữ; đầu ra theo đúng cấu trúc 9.1 (vai trò đề `CHECKPOINT`, `MOCK`, `CERT`, luật bốc đề, capstone); báo tiến độ; sinh lại phần lỗi tối đa 3 lần.
2. **A13. Lấy ảnh từ file nguồn:** tách ảnh nhúng trong docx, pptx, PDF (và trang PDF scan); mỗi ảnh trả file ảnh, vị trí (trang hay đoạn), mô tả ngắn do model vision viết, cờ "ảnh có chữ". Hiện `sources/extract` chỉ trả chữ và dòng `[HÌNH: ...]`.
3. **A14. Dùng ảnh khi sinh:** `activities/generate` và course builder dùng `available_media` (hợp đồng đã có, hiện mọi `mediaId` trả null) để gắn ảnh vào khối `IMAGE`, `STEP`, thẻ lý thuyết, câu hỏi có ô ảnh; chỉ dùng ảnh có trong danh sách; bước nào cần hình mà không có ảnh phù hợp thì để khung `[HÌNH: mô tả]` cho giáo viên.
4. **A15. Kiểm chéo độc lập:** sau khi sinh, một lượt model khác rà đáp án và nội dung đối chiếu file nguồn (và mã nguồn công cụ với môn lập trình); chỗ nghi ngờ gắn `[CẦN KIỂM TRA: lý do]`. Khoá Scratch 3.0 làm tay, lượt này tìm ra 6 đến 9 lỗi mỗi khoá.
5. **Gói riêng theo môn:**
   - Lập trình: A6 (ảnh khối từ DSL, hoặc khối `BLOCKS` nếu moov-app chọn), A8 (dự án mẫu và rubric), bảng khối cho Scratch Jr và App Inventor.
   - Toán: A4 (code giải đáp án và đáp án nhiễu), hình vẽ bằng code từ tham số (hình học, biểu đồ, trục số; SVG, không chữ cứng), công thức LaTeX.
   - Tiếng Anh: A5 (lọc từ vựng), câu và từ có audio TTS, flashcard.
   - STEAM: khung hình mô tả cho đội chụp ảnh thật, kiểm an toàn theo tuổi.
6. **Đa ngôn ngữ:** A9 (glossary, dịch `strings.<lang>.json`, kiểm cấu trúc sau dịch). Ảnh lấy từ file nguồn giữ nguyên khi dịch: ưu tiên ảnh không có chữ.

### 9.3. Thứ tự đề nghị
1. Course builder thành dịch vụ (9.2.1) + A15, chạy cho Lập trình (Scratch 3) để so với bản làm tay.
2. A13, A14 (ảnh từ file nguồn): mở được cho mọi môn.
3. Gói Toán (A4 + hình vẽ bằng code) khi chủ dự án chốt chuẩn kiến thức.
4. A9 đa ngôn ngữ; A6, A8 cho lập trình; Tiếng Anh, STEAM sau.
