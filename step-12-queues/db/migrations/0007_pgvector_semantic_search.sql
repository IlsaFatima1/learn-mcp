-- Step 08: pgvector semantic search on the same Neon database, under the same forced row-level security.
-- Never disables RLS. pgvector adds a `vector` type; it is not a separate vector database.
-- Reversible-ish: this migration only adds an extension, two tables and one column; it drops nothing.
-- Safe to re-run: IF NOT EXISTS / ADD COLUMN IF NOT EXISTS.

CREATE EXTENSION IF NOT EXISTS vector;

-- bge-m3 on Cloudflare Workers AI emits 1,024-dimensional embeddings.
-- A pgvector `vector(1024)` column must match the model exactly.

-- One document per (company, document). Company in every key.
CREATE TABLE IF NOT EXISTS policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  title text NOT NULL,
  source_uri text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One passage per rule, stored with its document and line number, embedding vector(1024).
CREATE TABLE IF NOT EXISTS policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL,
  content text NOT NULL,
  embedding vector(1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Semantic search over product descriptions, same table, same policies, same company scoping.
-- Nullable, additive column; existing rows are unaffected.
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_description text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Company-scoped lookups (RLS filters rows, but the filter + index keep scans small).
CREATE INDEX IF NOT EXISTS policy_documents_org_idx ON policy_documents (org_id);
CREATE INDEX IF NOT EXISTS policy_passages_org_idx ON policy_passages (org_id);
CREATE INDEX IF NOT EXISTS policy_passages_doc_idx ON policy_passages (org_id, document_id);

-- pgvector HNSW index for cosine distance (<=>). pgvector supports HNSW up to 2000 dimensions; 1024 is safe.
-- HNSW is approximate; with small per-company sets and an org filter, exact scan is also fine. Built IF NOT EXISTS.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);

-- Forced row-level security, identical policy shape to step 06. Fail closed when app.tenant_id is unset.
DO $$
DECLARE
  t text;
  tables text[] := ARRAY['policy_documents','policy_passages'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END $$;

-- products already has forced RLS from step 06; adding a column does not weaken it.

REVOKE TRUNCATE ON TABLE policy_documents, policy_passages FROM PUBLIC;
