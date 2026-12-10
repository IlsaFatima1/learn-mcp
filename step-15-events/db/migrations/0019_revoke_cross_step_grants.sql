-- 0019: remove cross-step role access from the Step 15 branch.
--
-- Why this exists:
--   This branch was copied from the Step 14 branch, so migrations 0014 and 0015
--   (Step 13 files) left grants for roles that belong to other steps:
--   step07_dedicated_connector, step13_connector and step14_connector.
--   Step 15 must not depend on, or expose data to, another step's role.
--
-- Scope:
--   * revoke every table, sequence and schema privilege from those three roles;
--   * keep step15_app (NOBYPASSRLS) with only the DML it needs;
--   * do not create, alter or drop any role.
--
-- Forward-only and idempotent. Guards make it a no-op where a role is absent.
--
-- Resolved: step15_connector was deleted from the Neon Console (branch step-15,
--   Roles, Delete role). SQL could not remove its neon_superuser membership
--   because neondb_owner has no ADMIN option on that role. Step 15 uses
--   step15_app only. See NOTES.md.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step13_connector') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM step13_connector;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM step13_connector;
    REVOKE ALL ON SCHEMA public FROM step13_connector;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step14_connector') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM step14_connector;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM step14_connector;
    REVOKE ALL ON SCHEMA public FROM step14_connector;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step07_dedicated_connector') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM step07_dedicated_connector;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM step07_dedicated_connector;
    REVOKE ALL ON SCHEMA public FROM step07_dedicated_connector;
  END IF;

  -- Keep the Step 15 app role with the minimum the Worker needs: data only.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step15_app') THEN
    GRANT USAGE ON SCHEMA public TO step15_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO step15_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO step15_app;
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM step15_app;
    REVOKE CREATE ON SCHEMA public FROM step15_app;
  END IF;
END $$;
