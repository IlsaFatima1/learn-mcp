-- Step 12 repair: ensure counter invariants exist for databases that applied older 0009.
-- Forward-only. Do not rewrite 0009/0010. Do not apply remotely from this session.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM imports
    WHERE processed_rows < 0 OR successful_rows < 0 OR failed_rows < 0 OR total_rows < 0
       OR processed_rows > total_rows
       OR successful_rows > total_rows
       OR failed_rows > total_rows
       OR successful_rows + failed_rows > total_rows
       OR processed_rows <> successful_rows + failed_rows
  ) THEN
    RAISE EXCEPTION 'imports table contains rows that violate counter invariants; remediate data before adding constraints';
  END IF;
END $$;

ALTER TABLE imports DROP CONSTRAINT IF EXISTS imports_processed_rows_le_total;
ALTER TABLE imports ADD CONSTRAINT imports_processed_rows_le_total CHECK (processed_rows <= total_rows);
ALTER TABLE imports DROP CONSTRAINT IF EXISTS imports_successful_rows_le_total;
ALTER TABLE imports ADD CONSTRAINT imports_successful_rows_le_total CHECK (successful_rows <= total_rows);
ALTER TABLE imports DROP CONSTRAINT IF EXISTS imports_failed_rows_le_total;
ALTER TABLE imports ADD CONSTRAINT imports_failed_rows_le_total CHECK (failed_rows <= total_rows);
ALTER TABLE imports DROP CONSTRAINT IF EXISTS imports_success_plus_failed_le_total;
ALTER TABLE imports ADD CONSTRAINT imports_success_plus_failed_le_total CHECK (successful_rows + failed_rows <= total_rows);
ALTER TABLE imports DROP CONSTRAINT IF EXISTS imports_processed_eq_success_plus_failed;
ALTER TABLE imports ADD CONSTRAINT imports_processed_eq_success_plus_failed CHECK (processed_rows = successful_rows + failed_rows);

-- Connector role note (manual, do not run automatically here):
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE import_batches TO step12_connector;
