-- Cấu hình học thử per-tenant (user 2026-09-16: "lỡ trung tâm không cho học thử").
-- true  = theo data (consultant-v5: chỉ nhắc học thử khi FAQ/pricing/programs có nói)
-- false = trung tâm KHÔNG học thử: AI không mời/hứa/gợi ý học thử, hỏi thì nói không có + mời tham quan/gọi lại.
-- Mặc định true để tenant đang dùng không đổi hành vi.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS trial_enabled boolean NOT NULL DEFAULT true;
