# Prompt CHANGELOG

Mỗi lần đổi prompt = 1 dòng: ngày · file · lý do · eval score trước/sau (npm run eval).

| Ngày | File | Version | Lý do | Eval trước → sau |
|---|---|---|---|---|
| 2026-09-12 | consultant.system.md | consultant-v1 | Bản đầu theo plan §5.3 (Phase 0). | — → **4/5** live qwen3.7-flash (cache 97%, $0.0001/lượt, 2.3s). Fail: en-trial câu hỏi không ở cuối. Lưu ý: xác nhận SĐT "Em là <PHONE_1>" hơi gượng. |
| 2026-09-12 | evaluation.system.md | evaluation-v1 | Bản đầu theo plan §7 (Phase 3). {{child}} placeholder, không nêu số. | — → chưa chạy |
| 2026-09-14 | consultant.system.md + builder | consultant-v2 | Prod: Qwen Flash bỏ META ~85% lượt → lead_state kẹt (12 tuổi/STEM dù khách đổi 5 tuổi/bóng đá). Thêm <reminder> mỗi lượt ở user msg, rule latest-wins, fallback meta-extract call (lead_state.extract.md). | 4/5 → 5/5 (cache 97%, $0.00011/lượt) |
