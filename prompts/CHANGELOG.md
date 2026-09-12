# Prompt CHANGELOG

Mỗi lần đổi prompt = 1 dòng: ngày · file · lý do · eval score trước/sau (npm run eval).

| Ngày | File | Version | Lý do | Eval trước → sau |
|---|---|---|---|---|
| 2026-09-12 | consultant.system.md | consultant-v1 | Bản đầu theo plan §5.3 (Phase 0). | — → **4/5** live qwen3.7-flash (cache 97%, $0.0001/lượt, 2.3s). Fail: en-trial câu hỏi không ở cuối. Lưu ý: xác nhận SĐT "Em là <PHONE_1>" hơi gượng. |
| 2026-09-12 | evaluation.system.md | evaluation-v1 | Bản đầu theo plan §7 (Phase 3). {{child}} placeholder, không nêu số. | — → chưa chạy |
