-- AI_ADDON_PRICING_PLAN §3.3 — reserve → commit, thay cho đếm-SAU-lượt.
--
-- VẤN ĐỀ ĐANG SỬA: gate hiện đọc SUM(credits) rồi mới cho chạy. Hai lượt song song
-- cùng đọc thấy "còn đủ", cùng chạy, và tổng vượt trần. Với trần LƯỢT miễn phí thì
-- lệch vài lượt không ai quan tâm (nợ này đã ghi ở AI_SERVICE_PLAN "Còn nợ"). Với
-- credit trả tiền thì đó là phục vụ vượt phần khách đã mua.
--
-- WHY bảng reservation chứ không phải cột counter trên 1 row/root?
--   Counter thì UPDATE có khoá row nên atomic thật, NHƯNG lượt chết giữa chừng sẽ
--   giữ phần đã trừ vĩnh viễn — không có gì để biết mà hoàn lại. Reservation có
--   `expires_at`, nên lượt treo tự hết hiệu lực mà không cần ai dọn.
--
-- WHY expired KHÔNG cần job dọn mới đúng?
--   Mọi phép tính số dư đều lọc `expires_at > now()`, nên row hết hạn ngừng chiếm
--   chỗ NGAY, không chờ job. Job dọn (nếu thêm sau) chỉ để bảng khỏi phình — không
--   phải điều kiện đúng đắn.

CREATE TABLE IF NOT EXISTS ai_credit_reservations (
    id          bigserial PRIMARY KEY,
    root_id     integer NOT NULL,
    partner_id  integer NOT NULL,
    purpose     text    NOT NULL,
    -- Giữ theo TRẦN của hành động (chat: 4). Phần thừa hoàn lại lúc commit — không
    -- biết trước lượt này lạnh hay có RAG cho tới khi chạy xong.
    credits     integer NOT NULL CHECK (credits > 0),
    -- Ngày theo timezone tenant, khớp ai_credit_events.day. Lệch là tổng tháng lệch.
    day         date    NOT NULL,
    -- Lượt chết giữa chừng tự nhả chỗ sau mốc này.
    expires_at  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Đường nóng: cộng phần đang giữ của 1 root trong tháng. Lọc luôn expires_at để
-- index phục vụ đúng câu query thật.
CREATE INDEX IF NOT EXISTS ai_credit_reservations_live_idx
    ON ai_credit_reservations (root_id, day, expires_at);
