-- Review 2026-09-25 P1-3 — quyền xoá dữ liệu (B7, NĐ13/PDPA).
--
-- deleteCustomerChats xoá `chats` (messages theo FK cascade) nhưng `pii_vault` và `chat_feedback`
-- KHÔNG có FK → SĐT/email/tên (đã mã hoá) và comment feedback của khách đã yêu cầu xoá còn lại vĩnh
-- viễn; chat tạo lại cùng chat_id (widget giữ id trong localStorage) còn đọc lại được PII cũ.
--
-- Dọn dòng mồ côi TRƯỚC khi thêm FK: đó chính là PII của các chat đã bị xoá theo yêu cầu — đúng thứ
-- lẽ ra phải xoá từ đầu. Không có luồng hợp lệ nào ghi vault/feedback cho chat chưa tồn tại
-- (savePiiRefs chạy sau getOrCreateChat; endpoint feedback kiểm chat trước khi ghi).

DELETE FROM pii_vault v WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id = v.chat_id);
ALTER TABLE pii_vault
    ADD CONSTRAINT pii_vault_chat_fk FOREIGN KEY (chat_id) REFERENCES chats (id) ON DELETE CASCADE;

DELETE FROM chat_feedback f WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id = f.chat_id);
ALTER TABLE chat_feedback
    ADD CONSTRAINT chat_feedback_chat_fk FOREIGN KEY (chat_id) REFERENCES chats (id) ON DELETE CASCADE;
