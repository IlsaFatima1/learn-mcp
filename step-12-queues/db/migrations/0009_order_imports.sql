-- Step 12: background CSV order imports.
-- Business data lives in Neon under tenant row-level security.
-- The Worker's connector role must NOT have BYPASSRLS; the tenant is set per
-- transaction with set_config('app.tenant_id', $1, true).

CREATE TABLE IF NOT EXISTS imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  processed_rows INTEGER NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  successful_rows INTEGER NOT NULL DEFAULT 0 CHECK (successful_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  error_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id),
  CHECK (processed_rows <= total_rows),
  CHECK (successful_rows <= total_rows),
  CHECK (failed_rows <= total_rows),
  CHECK (successful_rows + failed_rows <= total_rows),
  CHECK (processed_rows = successful_rows + failed_rows)
);

CREATE INDEX IF NOT EXISTS imports_org_created_idx ON imports (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS imports_status_idx ON imports (org_id, status);

CREATE TABLE IF NOT EXISTS import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'refused')),
  order_id TEXT,
  failure_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS import_rows_status_idx ON import_rows (org_id, import_id, status);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON imports;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_rows;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE is not covered by RLS.
REVOKE TRUNCATE ON TABLE imports, import_rows FROM PUBLIC;

-- After creating the Step 12 connector role, grant it DML (never BYPASSRLS):
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports, import_rows TO step12_connector;
