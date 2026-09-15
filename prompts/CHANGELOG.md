# Prompt CHANGELOG

Mỗi lần đổi prompt = 1 dòng: ngày · file · lý do · eval score trước/sau (npm run eval).

| Ngày | File | Version | Lý do | Eval trước → sau |
|---|---|---|---|---|
| 2026-09-12 | consultant.system.md | consultant-v1 | Bản đầu theo plan §5.3 (Phase 0). | — → **4/5** live qwen3.7-flash (cache 97%, $0.0001/lượt, 2.3s). Fail: en-trial câu hỏi không ở cuối. Lưu ý: xác nhận SĐT "Em là <PHONE_1>" hơi gượng. |
| 2026-09-12 | evaluation.system.md | evaluation-v1 | Bản đầu theo plan §7 (Phase 3). {{child}} placeholder, không nêu số. | — → chưa chạy |
| 2026-09-14 | consultant.system.md + builder | consultant-v2 | Prod: Qwen Flash bỏ META ~85% lượt → lead_state kẹt (12 tuổi/STEM dù khách đổi 5 tuổi/bóng đá). Thêm <reminder> mỗi lượt ở user msg, rule latest-wins, fallback meta-extract call (lead_state.extract.md). | 4/5 → 5/5 (cache 97%, $0.00011/lượt) |
| 2026-09-15 | consultant.system.md + tools.json + consultant.ts | consultant-v3 | User: "phải hỏi thêm tên". parent_name vào chuỗi thu thập (trước phone); rule 5 viết lại kiểu checklist (a/b/c + câu mẫu vi/en) — bản nháp đầu làm Qwen bỏ xác nhận SĐT + hỏi "Em tên gì ạ?" (sai ngôi) → 3/5. Rule 5b từ chối off-topic kể cả "1+1". Rule 4 ép câu hỏi là câu CUỐI. Server: khách xưng tên sau khi lead đã có → gọi lại create_lead cùng phone_ref (BE dedupe cập nhật tên tạm "Khách chat AI"); lead_state luôn lưu phone_ref sau khi tạo lead. Eval thêm case vn-name-after-phone; checker chấp nhận markdown sau dấu hỏi. | 4/5 → **5/6 – 6/6** (7 run: 5/5,4/5,5/5,5/5,6/6,5/6; fail còn lại = "closing question" ngẫu nhiên của Flash, không phải nội dung) |
