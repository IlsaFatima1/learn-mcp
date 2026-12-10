-- Step 13: durable year-end sales reports (Cloudflare Workflows).
-- Forward-only. Tenant-scoped like every other business table: rows carry org_id,
-- RLS is enabled AND forced, and the app sets app.tenant_id per transaction.

CREATE TABLE IF NOT EXISTS sales_reports (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL DEFAULT '',
  year INTEGER NOT NULL CHECK (year >= 2000 AND year <= 2100),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  totals_json JSONB,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS sales_reports_org_created_idx
  ON sales_reports (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sales_reports_org_status_idx
  ON sales_reports (org_id, status, updated_at DESC);

-- One row per (page, dimension, key). A retried page step replaces its own rows,
-- so retries never double count; the aggregate step only sums these rows.
CREATE TABLE IF NOT EXISTS sales_report_rollups (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  page_index INTEGER NOT NULL CHECK (page_index >= 0),
  dimension TEXT NOT NULL CHECK (dimension IN ('total', 'month', 'product', 'customer')),
  dim_key TEXT NOT NULL,
  dim_label TEXT NOT NULL DEFAULT '',
  revenue NUMERIC(16,2) NOT NULL DEFAULT 0,
  orders INTEGER NOT NULL DEFAULT 0,
  units INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id, page_index, dimension, dim_key),
  FOREIGN KEY (org_id, report_id) REFERENCES sales_reports (org_id, report_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS sales_report_rollups_report_idx
  ON sales_report_rollups (org_id, report_id, dimension);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales_reports;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_report_rollups ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_report_rollups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales_report_rollups;
CREATE POLICY tenant_isolation ON sales_report_rollups
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON sales_reports FROM PUBLIC;
REVOKE TRUNCATE ON sales_report_rollups FROM PUBLIC;

-- Connector role note (run once per environment, never automatically here):
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sales_reports, sales_report_rollups TO <connector_role>;
