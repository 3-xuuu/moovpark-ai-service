-- TC-G-08: conversation history needs an editable label, a soft-delete marker and a
-- retention-friendly timestamp. Hard delete is reserved for the PDPA customer erase path.
ALTER TABLE chats ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_chats_partner_deleted ON chats (partner_id, deleted_at);
