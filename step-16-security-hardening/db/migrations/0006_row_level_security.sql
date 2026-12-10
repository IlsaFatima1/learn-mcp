-- Step 06: Row-level security for every business table.
-- The connector role (used by the Worker) must have NO BYPASSRLS.
-- Migrations run as the owner role, which may have BYPASSRLS.

-- Helper note: app.tenant_id is set per transaction via
--   SELECT set_config('app.tenant_id', $1, true);
-- current_setting(..., true) returns NULL when unset, so policies fail closed.

DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    'customers','categories','products','orders','order_items',
    'staging.flat_sales','staging.flat_sales_1nf','staging.orders_2nf','staging.order_items_2nf'
  ];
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

-- Revoke TRUNCATE from PUBLIC on business tables (TRUNCATE is not covered by RLS).
REVOKE TRUNCATE ON TABLE customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON TABLE staging.flat_sales, staging.flat_sales_1nf, staging.orders_2nf, staging.order_items_2nf FROM PUBLIC;

-- Ensure no SECURITY DEFINER functions are owned/accessible in an unsafe way for app use.
-- (Project-specific hardening; connector role should not be granted EXECUTE on SECURITY DEFINER functions.)
