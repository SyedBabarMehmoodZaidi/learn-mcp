-- Migration 0007: pgvector semantic search, sales policies, and product descriptions
-- Uses @cf/baai/bge-m3 embeddings (1024 dimensions) stored inside Neon under FORCE RLS.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  source_filename TEXT NOT NULL CHECK (length(trim(source_filename)) > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Add plain-sentence product descriptions and their 1024-dim embeddings.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

UPDATE products
SET description = COALESCE(
  NULLIF(trim(description), ''),
  name || ' (' || sku || ') — commercial distribution stock item ready for fulfillment and cold-chain or standard warehouse storage.'
)
WHERE description IS NULL OR length(trim(description)) = 0;

-- HNSW cosine distance indexes (used once tables grow beyond small sequential-scan sizes).
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON products
  USING hnsw (description_embedding vector_cosine_ops);

-- Least-privilege DML grants for the NOBYPASSRLS connector role.
REVOKE ALL ON policy_documents, policy_passages FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

-- Row-level security does not apply to TRUNCATE; revoke it from both roles.
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
