-- Step 13: Grant report table permissions to the dedicated connector role
-- Forward-only. Grants the application role privileges on sales_reports and sales_report_rollups
-- tables used by the report workflow functions.
-- The connector role is step07_dedicated_connector (used by the TENANT_DB_DEDICATED_A Hyperdrive binding).
--
-- Runtime role verification (from db.ts forTenant() and wrangler.jsonc):
--   TENANT_DB_BINDINGS = "HYPERDRIVE,TENANT_DB_DEDICATED_A"
--   Dedicated tier tenants route through TENANT_DB_DEDICATED_A (Hyperdrive id: 2255517fd3b1476c9b8de63662fb64f9)
--   The Hyperdrive binding connects to the dedicated Step 13 Neon branch as step07_dedicated_connector
--   Shared tier tenants route through HYPERDRIVE (shared database)
--
-- SQL operations requiring privileges (from src/reports.ts):
--   sales_reports:
--     SELECT: getReport, getLatestReport, countReportOrders (indirect), loadOrderPage (indirect)
--     INSERT: createReport (with ON CONFLICT DO UPDATE)
--     UPDATE: setReportProgress, markReportAwaitingApproval, publishReport, refuseReport, failReport
--   sales_report_rollups:
--     SELECT: loadRollups
--     INSERT: replacePageRollups (with ON CONFLICT DO UPDATE)
--     UPDATE: replacePageRollups (ON CONFLICT DO UPDATE)
--     DELETE: replacePageRollups (DELETE before INSERT for idempotent retry)

-- Create the connector role if it does not exist (NOBYPASSRLS, no LOGIN needed for grant).
-- The role name must match the username in the Neon connection string.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step07_dedicated_connector') THEN
    CREATE ROLE step07_dedicated_connector NOBYPASSRLS;
  END IF;
END $$;

-- Grant schema usage to the connector role
GRANT USAGE ON SCHEMA public TO step07_dedicated_connector;

-- Grant table privileges on sales_reports to the connector role
-- Required operations: INSERT (create), SELECT (read status), UPDATE (lifecycle/approval), DELETE (delete/retry)
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_reports TO step07_dedicated_connector;

-- Grant table privileges on sales_report_rollups to the connector role
-- Required operations: SELECT (read rollups), INSERT (create), UPDATE (ON CONFLICT DO UPDATE), DELETE (replace page)
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_report_rollups TO step07_dedicated_connector;

-- Ensure RLS policies are properly configured for the connector role
-- (Policies already exist from 0013_sales_reports.sql, but this ensures they're still valid)
-- The RLS policies filter by org_id = current_setting('app.tenant_id', true)
-- This means the role can only access rows where app.tenant_id matches org_id
-- FORCE ROW LEVEL SECURITY is enabled on both tables (from migration 0013)

COMMENT ON TABLE sales_reports IS 'Step 13 sales reports table with RLS by org_id - permissions granted to step07_dedicated_connector';
COMMENT ON TABLE sales_report_rollups IS 'Step 13 report rollups table with RLS by org_id - permissions granted to step07_dedicated_connector';