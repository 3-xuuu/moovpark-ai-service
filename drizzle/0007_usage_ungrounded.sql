-- Review 2026-09-16: đo "hallucination rate" (plan §16.6) — số lượt có SỐ LIỆU trong reply
-- không tìm thấy ở nguồn (tenant block / tool result / tin khách / history). Chỉ đếm, chưa chặn.
-- Chi tiết từng lượt ở messages.meta->'ungrounded_numbers'.
ALTER TABLE usage_daily ADD COLUMN IF NOT EXISTS ungrounded integer NOT NULL DEFAULT 0;
