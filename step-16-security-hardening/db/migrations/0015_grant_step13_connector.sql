-- Step 13: grant the actual Step 13 connector role the privileges the app needs.
--
-- Why this exists:
--   0014_report_table_permissions.sql granted privileges to `step07_dedicated_connector`
--   (the Step 07 dedicated integration role), but the Step 13 Worker connects through
--   Hyperdrive `step-13-hyperdrive` as `step13_connector`. The mismatch caused
--   "permission denied for table sales_reports" at runtime.
--
-- Forward-only and idempotent (GRANT can be repeated). The role must already exist
-- in the Neon project; this migration does not create roles.
-- RLS is unchanged: the role stays NOBYPASSRLS and FORCE ROW LEVEL SECURITY remains
-- on, so queries are still filtered by current_setting('app.tenant_id', true).

GRANT USAGE ON SCHEMA public TO step13_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  categories,
  company_playbooks,
  customers,
  import_batches,
  import_rows,
  imports,
  order_items,
  orders,
  policy_documents,
  policy_passages,
  products,
  sales_report_rollups,
  sales_reports
TO step13_connector;

COMMENT ON TABLE sales_reports IS 'Step 13 sales reports table with RLS by org_id - app role step13_connector';
COMMENT ON TABLE sales_report_rollups IS 'Step 13 report rollups table with RLS by org_id - app role step13_connector';
