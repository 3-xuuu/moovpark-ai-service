-- Phase 0: chats/messages/pii_vault/tenant_settings/usage_daily (plan §10).
-- kb_documents/kb_chunks (pgvector) → migration riêng ở Phase 2.

CREATE TABLE chats (
    id            text PRIMARY KEY,
    partner_id    integer NOT NULL,
    customer_id   bigint  NOT NULL,
    lang          text,
    mode          text NOT NULL DEFAULT 'live',   -- live | sandbox
    lead_state    jsonb,
    lead_id       integer,
    handoff_at    timestamptz,
    last_message  text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chats_partner_updated_idx ON chats (partner_id, updated_at DESC);
CREATE INDEX chats_partner_customer_idx ON chats (partner_id, customer_id);

CREATE TABLE messages (
    id             bigserial PRIMARY KEY,
    chat_id        text NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role           text NOT NULL,                 -- user | assistant | tool
    content        text NOT NULL,                 -- bản đã mask PII
    tool_calls     jsonb,
    meta           jsonb,                         -- META block model trả
    prompt_version text,
    tokens_in      integer,
    cached_tokens  integer,
    tokens_out     integer,
    cost_usd       numeric(10,6),
    latency_ms     integer,
    ttft_ms        integer,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_chat_idx ON messages (chat_id, id);

CREATE TABLE pii_vault (
    chat_id    text NOT NULL,
    ref        text NOT NULL,
    cipher     text NOT NULL,                     -- AES-GCM base64 iv.tag.data
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (chat_id, ref)
);

CREATE TABLE tenant_settings (
    partner_id         integer PRIMARY KEY,
    tone               text,
    extra_instructions text,
    updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_daily (
    root_id       integer NOT NULL,
    day           date    NOT NULL,
    turns         integer NOT NULL DEFAULT 0,
    tokens_in     integer NOT NULL DEFAULT 0,
    cached_tokens integer NOT NULL DEFAULT 0,
    tokens_out    integer NOT NULL DEFAULT 0,
    cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
    unanswered    integer NOT NULL DEFAULT 0,
    leads         integer NOT NULL DEFAULT 0,
    PRIMARY KEY (root_id, day)
);
