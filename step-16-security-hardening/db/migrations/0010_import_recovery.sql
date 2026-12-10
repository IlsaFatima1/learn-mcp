-- Step 12 recovery: durable enqueue checkpoints and reconciliation state.
-- Fresh-branch compatible; do not apply remotely from this session.

CREATE TABLE IF NOT EXISTS import_batches (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL CHECK (batch_index >= 0),
  row_numbers INTEGER[] NOT NULL,
  status TEXT NOT NULL DEFAULT 'prepared'
    CHECK (status IN ('prepared', 'enqueued', 'send_failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT NOT NULL DEFAULT '',
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  enqueued_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_index),
  FOREIGN KEY (org_id, import_id) REFERENCES imports(org_id, import_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS import_batches_org_status_idx
  ON import_batches (org_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS import_batches_import_idx
  ON import_batches (org_id, import_id, batch_index);

ALTER TABLE import_rows ADD COLUMN IF NOT EXISTS batch_index INTEGER;

ALTER TABLE imports ADD COLUMN IF NOT EXISTS total_batches INTEGER NOT NULL DEFAULT 0;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS enqueued_batches INTEGER NOT NULL DEFAULT 0;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS enqueue_state TEXT NOT NULL DEFAULT 'pending'
  CHECK (enqueue_state IN ('pending', 'enqueuing', 'enqueued', 'enqueue_failed', 'compensated'));
ALTER TABLE imports ADD COLUMN IF NOT EXISTS last_enqueue_error TEXT NOT NULL DEFAULT '';
ALTER TABLE imports ADD COLUMN IF NOT EXISTS recovery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_batches;
CREATE POLICY tenant_isolation ON import_batches
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON import_batches FROM PUBLIC;
