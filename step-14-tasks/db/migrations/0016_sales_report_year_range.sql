-- Step 14 fix: sales_reports keeps the requested range, not only its first year.
-- Forward-only and idempotent. Existing rows are backfilled to a single year so
-- old reports keep working unchanged.

ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS end_year INTEGER;

UPDATE sales_reports SET end_year = year WHERE end_year IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sales_reports_year_range_check'
  ) THEN
    ALTER TABLE sales_reports
      ADD CONSTRAINT sales_reports_year_range_check
      CHECK (end_year IS NULL OR (end_year >= year AND end_year <= 2100));
  END IF;
END $$;

-- Connector role note (run once per environment, never automatically here):
--   the existing SELECT/INSERT/UPDATE grants on sales_reports already cover the new column.
