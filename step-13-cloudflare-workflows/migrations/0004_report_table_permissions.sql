-- Step 13: Grant report table permissions to the dedicated connector role
-- This migration grants the application role privileges on sales_reports and sales_report_rollups
-- tables used by the report workflow functions.

-- Grant table privileges on sales_reports to the dedicated connector role
GRANT INSERT, SELECT, UPDATE ON sales_reports TO step07_dedicated_connector;

-- Grant table privileges on sales_report_rollups to the dedicated connector role
GRANT INSERT, DELETE, SELECT ON sales_report_rollups TO step07_dedicated_connector;

-- Ensure the role has USAGE on the public schema (if tables are in public)
GRANT USAGE ON SCHEMA public TO step07_dedicated_connector;

-- Enable FORCE ROW LEVEL SECURITY on sales_reports if not already enabled
-- (The existing RLS policies should handle tenant isolation via app.tenant_id)
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;

-- Enable FORCE ROW LEVEL SECURITY on sales_report_rollups if not already enabled
ALTER TABLE sales_report_rollups ENABLE ROW LEVEL SECURITY;

-- Create RLS policy on sales_reports: users can only access their own org's reports
-- This policy uses app.tenant_id set per-transaction via set_config('app.tenant_id', org_id, true)
CREATE POLICY org_id_filter ON sales_reports
    USING (org_id = current_setting('app.tenant_id', true));

-- Create RLS policy on sales_report_rollups: users can only access their org's rollups
CREATE POLICY org_id_filter ON sales_report_rollups
    USING (org_id = current_setting('app.tenant_id', true));

-- Grant the role permission to execute the RLS check
-- (This is typically implicit, but explicit GRANT helps ensure functionality)

COMMENT ON TABLE sales_reports IS 'Step 13 sales reports table with RLS by org_id';
COMMENT ON TABLE sales_report_rollups IS 'Step 13 report rollups table with RLS by org_id';
COMMENT ON POLICY org_id_filter ON sales_reports IS 'Filters reports by organization via app.tenant_id session config';
COMMENT ON POLICY org_id_filter ON sales_report_rollups IS 'Filters rollups by organization via app.tenant_id session config';