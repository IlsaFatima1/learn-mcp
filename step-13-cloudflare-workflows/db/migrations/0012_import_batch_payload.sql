-- Forward-only: store batch row payloads so recovery/reconcile can resend without
-- relying on non-existent import_rows payload columns. Safe for DBs that already applied 0009-0011.

ALTER TABLE import_batches ADD COLUMN IF NOT EXISTS rows_json JSONB NOT NULL DEFAULT '[]'::jsonb;
