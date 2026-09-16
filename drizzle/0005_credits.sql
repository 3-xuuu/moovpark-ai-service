-- AI_ADDON_PRICING_PLAN §3.2 — sổ tiêu credit theo TỪNG hành động.
--
-- WHY thêm bảng mới thay vì cộng cột vào usage_daily?
--   usage_daily gộp theo (root_id, day) nên không trả lời được 2 câu sẽ bị hỏi ngay khi
--   bắt đầu thu tiền: "chi nhánh nào đốt hết credit của cả chuỗi" (cần partner_id) và
--   "sao tháng này hết nhanh vậy" (cần từng dòng để dựng lịch sử + refund từng dòng khi
--   AI trả lời sai). Gộp sẵn thì mất vĩnh viễn, không dựng lại được.
--
-- WHY ghi partner_id dù ví credit gộp ở root?
--   Cấp và chặn ở root (§0.3), nhưng ĐO phải chi tiết — nếu không thì mọi chuỗi nhiều
--   cơ sở sẽ mở ticket "ai tiêu hết credit của tôi" mà không ai điều tra được.
--
-- Bảng này ở giai đoạn này CHỈ GHI NHẬN, chưa chặn ai. Enforcement (reserve/commit)
-- là migration sau.

CREATE TABLE IF NOT EXISTS ai_credit_events (
    id          bigserial PRIMARY KEY,
    root_id     integer NOT NULL,
    -- Node widget thực sự phát sinh (zone/chi nhánh). Bằng root_id nếu chạy ở root.
    partner_id  integer NOT NULL,
    -- NULL với kb_index / report_draft (không gắn hội thoại nào).
    chat_id     text REFERENCES chats (id) ON DELETE SET NULL,
    -- 'chat' | 'report_draft' | 'kb_index' — khớp CreditPurpose ở src/llm/credits.ts.
    purpose     text NOT NULL,
    credits     integer NOT NULL,
    -- Giá vốn THẬT của hành động, để đối chiếu bảng tra credit với thực tế (creditDrift).
    cost_usd    numeric(12, 6) NOT NULL DEFAULT 0,
    -- Ngày theo TIMEZONE TENANT (không phải UTC) — khớp cách usage_daily.day được tính,
    -- nếu lệch thì tổng tháng của 2 bảng sẽ không bao giờ khớp nhau.
    day         date NOT NULL,
    -- {cacheHit,rag,toolRounds} với chat; {chunkCount} với kb_index. Để truy lại vì sao
    -- lượt đó bị tính N credit mà không phải đọc lại code của phiên bản cũ.
    shape       jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Tổng credit tháng theo root (đường nóng: gate + màn balance).
CREATE INDEX IF NOT EXISTS ai_credit_events_root_day_idx
    ON ai_credit_events (root_id, day);

-- Điều tra theo chi nhánh + dựng màn "lịch sử tiêu credit" (mới nhất trước).
CREATE INDEX IF NOT EXISTS ai_credit_events_root_partner_idx
    ON ai_credit_events (root_id, partner_id, created_at DESC);
