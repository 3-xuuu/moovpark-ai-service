-- Phase 2: CSAT feedback + mở rộng tenant_settings (không cần pgvector).

CREATE TABLE chat_feedback (
    id         bigserial PRIMARY KEY,
    chat_id    text NOT NULL,
    message_id bigint,
    thumbs     text NOT NULL,                     -- up | down
    comment    text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_feedback_chat_idx ON chat_feedback (chat_id);

ALTER TABLE tenant_settings
    ADD COLUMN scarcity_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN handoff_keywords text[] NOT NULL DEFAULT '{}';
