// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import crypto from "node:crypto";

/**
 * Step 15 REAL PostgreSQL integration (opt-in).
 *
 * Set STEP15_TEST_DATABASE_URL to a connection string for the Step 15 branch
 * (owner role, so it can insert and clean up). Every row this test writes uses a
 * random org id and is deleted in afterAll, so it never touches demo data.
 *
 * What it proves against a real database:
 *   * the outbox and threshold tables exist and are tenant-scoped;
 *   * FORCE ROW LEVEL SECURITY filters by app.tenant_id;
 *   * the threshold primary key blocks a second crossing (once per month);
 *   * the lease claim is atomic and a stale owner cannot mark delivered.
 *
 * Optional STEP15_TEST_CONNECTOR_URL (NOBYPASSRLS app role) adds the
 * cross-tenant read/update denial test.
 */

const OWNER_URL = process.env.STEP15_TEST_DATABASE_URL ?? "";
const CONNECTOR_URL = process.env.STEP15_TEST_CONNECTOR_URL ?? "";
const describeDb = OWNER_URL ? describe : describe.skip;
const describeRls = OWNER_URL && CONNECTOR_URL ? describe : describe.skip;

const ORG_A = `org-step15-test-a-${crypto.randomUUID().slice(0, 8)}`;
const ORG_B = `org-step15-test-b-${crypto.randomUUID().slice(0, 8)}`;
const MONTH = "2026-12-01";

async function connect(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

async function withTenant<T>(orgId: string, fn: (c: Client) => Promise<T>): Promise<T> {
  return withTenantAs(OWNER_URL, orgId, fn);
}

async function withTenantAs<T>(url: string, orgId: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = await connect(url);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

describeDb("Step 15 outbox and threshold (real PostgreSQL)", () => {
  beforeAll(async () => {
    const c = await connect(OWNER_URL);
    try {
      await c.query(
        `INSERT INTO outbox_events (org_id, event_id, name, payload)
         VALUES ($1, $2, 'order.created', '{"orderId":"ord-1"}'::jsonb)
         ON CONFLICT DO NOTHING`,
        [ORG_A, "evt_step15_test_order_1"],
      );
      await c.query(
        `INSERT INTO outbox_events (org_id, event_id, name, payload)
         VALUES ($1, $2, 'order.created', '{"orderId":"ord-b"}'::jsonb)
         ON CONFLICT DO NOTHING`,
        [ORG_B, "evt_step15_test_order_b"],
      );
    } finally {
      await c.end();
    }
  }, 60_000);

  afterAll(async () => {
    const c = await connect(OWNER_URL);
    try {
      await c.query("DELETE FROM outbox_events WHERE org_id = ANY($1::text[])", [[ORG_A, ORG_B]]);
      await c.query("DELETE FROM sales_threshold_state WHERE org_id = ANY($1::text[])", [[ORG_A, ORG_B]]);
    } finally {
      await c.end();
    }
  }, 60_000);

  it("applies migrations 0013-0016 and keeps forced RLS on the new tables", async () => {
    const c = await connect(OWNER_URL);
    try {
      const migrations = await c.query("SELECT name FROM schema_migrations ORDER BY name");
      const names = migrations.rows.map((r) => String(r.name));
      expect(names).toContain("0016_events.sql");

      const flags = await c.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class WHERE relname IN ('outbox_events', 'sales_threshold_state')`,
      );
      expect(flags.rows).toHaveLength(2);
      for (const row of flags.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    } finally {
      await c.end();
    }
  }, 60_000);

  it("emits exactly one threshold crossing per company and month", async () => {
    const first = await withTenant(ORG_A, (c) =>
      c.query(
        `INSERT INTO sales_threshold_state (org_id, month, threshold, total, event_id)
         VALUES ($1, $2::date, 900, 950, 'evt_threshold_1')
         ON CONFLICT (org_id, month) DO NOTHING
         RETURNING event_id`,
        [ORG_A, MONTH],
      ),
    );
    const second = await withTenant(ORG_A, (c) =>
      c.query(
        `INSERT INTO sales_threshold_state (org_id, month, threshold, total, event_id)
         VALUES ($1, $2::date, 900, 1200, 'evt_threshold_2')
         ON CONFLICT (org_id, month) DO NOTHING
         RETURNING event_id`,
        [ORG_A, MONTH],
      ),
    );
    expect(first.rows).toHaveLength(1);
    expect(second.rows).toHaveLength(0);
  });

  it("claims the outbox row atomically and blocks a stale owner from marking delivered", async () => {
    const claimSql = `UPDATE outbox_events
      SET delivery_state='claimed', lease_owner=$2,
          lease_until=now() + ($3::text || ' milliseconds')::interval,
          attempts=attempts+1, updated_at=now()
      WHERE org_id=$1 AND event_id=$4 AND delivery_state IN ('pending','failed','claimed')
        AND (lease_until IS NULL OR lease_until < now() OR lease_owner=$2)
      RETURNING event_id`;

    const ownerA = `worker-a-${crypto.randomUUID()}`;
    const ownerB = `worker-b-${crypto.randomUUID()}`;
    const a = await withTenant(ORG_A, (c) => c.query(claimSql, [ORG_A, ownerA, "60000", "evt_step15_test_order_1"]));
    expect(a.rows).toHaveLength(1);
    const b = await withTenant(ORG_A, (c) => c.query(claimSql, [ORG_A, ownerB, "60000", "evt_step15_test_order_1"]));
    expect(b.rows).toHaveLength(0);

    // Stale owner cannot win the final write.
    const stale = await withTenant(ORG_A, (c) =>
      c.query(
        `UPDATE outbox_events SET delivery_state='delivered'
         WHERE org_id=$1 AND event_id=$2 AND lease_owner=$3 AND delivery_state='claimed'
         RETURNING event_id`,
        [ORG_A, "evt_step15_test_order_1", ownerB],
      ),
    );
    expect(stale.rows).toHaveLength(0);

    const real = await withTenant(ORG_A, (c) =>
      c.query(
        `UPDATE outbox_events SET delivery_state='delivered'
         WHERE org_id=$1 AND event_id=$2 AND lease_owner=$3 AND delivery_state='claimed'
         RETURNING event_id`,
        [ORG_A, "evt_step15_test_order_1", ownerA],
      ),
    );
    expect(real.rows).toHaveLength(1);
  });
});

describeRls("Step 15 RLS with the NOBYPASSRLS connector role", () => {
  it("filters the outbox by the transaction tenant (org A never sees org B)", async () => {
    const a = await withTenantAs(CONNECTOR_URL, ORG_A, (c) => c.query("SELECT event_id FROM outbox_events"));
    const b = await withTenantAs(CONNECTOR_URL, ORG_B, (c) => c.query("SELECT event_id FROM outbox_events"));
    expect(a.rows.map((r) => r.event_id)).not.toContain("evt_step15_test_order_b");
    expect(b.rows.map((r) => r.event_id)).not.toContain("evt_step15_test_order_1");
  });

  it("refuses a write for another org (WITH CHECK)", async () => {
    await expect(
      withTenantAs(CONNECTOR_URL, ORG_A, (c) =>
        c.query(
          `INSERT INTO outbox_events (org_id, event_id, name, payload)
           VALUES ($1, 'evt_cross_tenant', 'order.created', '{}'::jsonb)`,
          [ORG_B],
        ),
      ),
    ).rejects.toThrow(/row-level security|violates/i);
  });

  it("has no BYPASSRLS and no schema-wide DDL rights", async () => {
    const c = await connect(CONNECTOR_URL);
    try {
      const row = await c.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
      expect(row.rows[0].rolbypassrls).toBe(false);
      const ddl = await c.query(
        "SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS can_create, has_table_privilege(current_user, 'outbox_events', 'TRUNCATE') AS can_truncate",
      );
      expect(ddl.rows[0].can_create).toBe(false);
      expect(ddl.rows[0].can_truncate).toBe(false);
    } finally {
      await c.end();
    }
  });

  it("returns no rows when no tenant context is set", async () => {
    const c = await connect(CONNECTOR_URL);
    try {
      const r = await c.query("SELECT event_id FROM outbox_events");
      expect(r.rows).toHaveLength(0);
    } finally {
      await c.end();
    }
  });

  it("connector sees only the tenant set for its transaction", async () => {
    const c = await connect(CONNECTOR_URL);
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
      const a = await c.query("SELECT event_id FROM outbox_events");
      await c.query("COMMIT");
      expect(a.rows.map((r) => r.event_id)).not.toContain("evt_step15_test_order_b");
    } finally {
      await c.end();
    }
  });
});
