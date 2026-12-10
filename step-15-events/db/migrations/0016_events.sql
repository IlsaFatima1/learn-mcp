-- Step 15: MCP Events extension.
--
-- Adds the transactional outbox and the per-company/month threshold state, both
-- tenant-scoped like every other business table: rows carry org_id, row-level
-- security is enabled AND forced, and the app sets app.tenant_id per transaction.
--
-- The outbox pattern guarantees that:
--   * a rolled-back order never produces an event (same transaction),
--   * a committed order keeps its event even if the Queue publish fails
--     (the row stays 'pending' and the scheduled reconciler republishes it).
--
-- Forward-only and idempotent.

CREATE TABLE IF NOT EXISTS outbox_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  payload JSONB NOT NULL,
  actor_user_id TEXT NOT NULL DEFAULT '',
  delivery_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'claimed', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

-- Poll and list-recent read in (created_at, event_id) order; the reverse index
-- serves both the cursor query and the "newest first" fallback tool.
CREATE INDEX IF NOT EXISTS outbox_events_org_created_idx
  ON outbox_events (org_id, created_at DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS outbox_events_org_name_created_idx
  ON outbox_events (org_id, name, created_at DESC, event_id DESC);
-- Reconciler scan: only unfinished rows, cheapest first.
CREATE INDEX IF NOT EXISTS outbox_events_pending_idx
  ON outbox_events (org_id, next_attempt_at)
  WHERE delivery_state IN ('pending', 'claimed');

-- One row per company and month. The primary key is the deduplication rule:
-- the first order that crosses the threshold inserts the row, and every later
-- order in the same month conflicts and emits nothing.
CREATE TABLE IF NOT EXISTS sales_threshold_state (
  org_id TEXT NOT NULL,
  month DATE NOT NULL,
  threshold NUMERIC(16,2) NOT NULL,
  total NUMERIC(16,2) NOT NULL,
  event_id TEXT NOT NULL,
  crossed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month)
);

CREATE INDEX IF NOT EXISTS sales_threshold_state_org_idx
  ON sales_threshold_state (org_id, month DESC);

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON outbox_events;
CREATE POLICY tenant_isolation ON outbox_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_threshold_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_threshold_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales_threshold_state;
CREATE POLICY tenant_isolation ON sales_threshold_state
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON outbox_events FROM PUBLIC;
REVOKE TRUNCATE ON sales_threshold_state FROM PUBLIC;

-- The Step 15 connector role connects through Hyperdrive `step-15-hyperdrive`.
-- RLS still applies: the role stays NOBYPASSRLS.
-- Guarded: that role was created through the Neon API and is now abandoned
-- (see NOTES.md). It may be deleted, so a fresh branch must still migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step15_connector') THEN
    GRANT USAGE ON SCHEMA public TO step15_connector;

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
      sales_reports,
      outbox_events,
      sales_threshold_state
    TO step15_connector;
  END IF;
END $$;

COMMENT ON TABLE outbox_events IS 'Step 15 transactional outbox for MCP Events, RLS by org_id';
COMMENT ON TABLE sales_threshold_state IS 'Step 15 once-per-company-month threshold crossing state, RLS by org_id';
