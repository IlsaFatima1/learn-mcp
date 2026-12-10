-- 0018: retire the unused Step 15 connector role.
--
-- 0016 granted schema/table privileges to `step15_connector`. That role was
-- created through the Neon API, which defaults it to BYPASSRLS, and neondb_owner
-- is not allowed to ALTER or DROP it ("Only roles with the CREATEROLE attribute
-- and the ADMIN option on role ... may alter this role."). Step 15 uses
-- `step15_app` (NOBYPASSRLS) instead, so revoke everything from the old role to
-- leave it with no access at all. Idempotent and safe to re-run.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step15_connector') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM step15_connector;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM step15_connector;
    REVOKE ALL ON SCHEMA public FROM step15_connector;
  END IF;
END $$;
