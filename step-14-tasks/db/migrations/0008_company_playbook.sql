-- Company-specific playbook settings for Skills over MCP (Step 10).
-- Stored in Neon (business DB) under tenant RLS. One row per company.
-- Admin-written fields are DATA rendered into the company-playbook skill; never instructions.

CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target_monthly NUMERIC(12,2),
  sales_target_quarterly NUMERIC(12,2),
  currency TEXT NOT NULL DEFAULT 'USD',
  product_terms TEXT NOT NULL DEFAULT '',
  company_rules TEXT NOT NULL DEFAULT '',
  signoff_steps TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL DEFAULT ''
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON company_playbooks;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));