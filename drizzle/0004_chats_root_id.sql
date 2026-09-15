-- Audit 2026-09-15 P1-6: chats.partner_id là NODE widget (zone/chi nhánh với PH family-web), còn admin
-- list / usage / CSAT query theo ROOT → chat của zone không lên. Thêm root_id (root tenant của partner,
-- ai-service lấy từ profile.rootTenantId lúc tạo chat). Backfill = partner_id (chat cũ hầu hết ở root;
-- chat zone cũ sẽ vẫn thiếu — chấp nhận, không có BE để tra root lúc migrate).

ALTER TABLE chats ADD COLUMN IF NOT EXISTS root_id integer;
UPDATE chats SET root_id = partner_id WHERE root_id IS NULL;
ALTER TABLE chats ALTER COLUMN root_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS chats_root_updated_idx ON chats (root_id, updated_at DESC);
