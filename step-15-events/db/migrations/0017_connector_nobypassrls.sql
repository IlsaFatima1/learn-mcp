-- Step 15: keep the app connector role inside row-level security.
--
-- Neon roles created through its API are BYPASSRLS by default. A BYPASSRLS app
-- role silently defeats the tenant isolation this bootcamp teaches, so Step 15
-- uses an app role created by the project owner with NOBYPASSRLS
-- (`step15_app`), and this migration pins that and grants it the tables.
--
-- Forward-only and idempotent. Guards make it a no-op where the role is absent
-- (for example a fresh clone that has not created it yet).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step15_app') THEN
    ALTER ROLE step15_app NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public TO step15_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO step15_app;
  END IF;
END $$;

COMMENT ON TABLE outbox_events IS 'Step 15 transactional outbox for MCP Events, RLS by org_id (app role step15_app, NOBYPASSRLS)';
COMMENT ON TABLE sales_threshold_state IS 'Step 15 once-per-company-month threshold crossing state, RLS by org_id (app role step15_app, NOBYPASSRLS)';
