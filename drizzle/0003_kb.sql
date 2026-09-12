-- requires-extension: vector
-- Phase 2: knowledge base (RAG) + embedding cache (plan §10).
-- File này CHỈ chạy khi server có pgvector (runner kiểm tra header trên). Máy dev không có
-- pgvector → bỏ qua, search_docs trả rỗng; prod ai-db (pgvector/pgvector:pg16) chạy đủ.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE kb_documents (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    partner_id  integer NOT NULL,                 -- 0 = GLOBAL (MoovPark soạn)
    title       text NOT NULL,
    file_name   text,
    mime        text,
    size        integer,
    status      text NOT NULL DEFAULT 'PENDING',  -- PENDING | INDEXED | FAILED
    error       text,
    chunk_count integer NOT NULL DEFAULT 0,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kb_documents_partner_idx ON kb_documents (partner_id, created_at DESC);

CREATE TABLE kb_chunks (
    id         bigserial PRIMARY KEY,
    doc_id     uuid NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
    partner_id integer NOT NULL,
    seq        integer NOT NULL,
    heading    text,
    content    text NOT NULL,
    embedding  vector(1024) NOT NULL,
    tsv        tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kb_chunks_partner_idx ON kb_chunks (partner_id);
CREATE INDEX kb_chunks_doc_idx ON kb_chunks (doc_id);
CREATE INDEX kb_chunks_tsv_idx ON kb_chunks USING gin (tsv);
CREATE INDEX kb_chunks_embedding_idx ON kb_chunks USING hnsw (embedding vector_cosine_ops);

-- Cache embedding theo sha256(text) → re-index không tốn tiền cho chunk không đổi (plan §16.4).
CREATE TABLE emb_cache (
    sha256     text PRIMARY KEY,
    model      text NOT NULL,
    embedding  vector(1024) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
