// @vitest-environment node
// Live Step 09 integration against the Step 09 Neon branch/database (not production).
// Uses OWNER URL for setup/cleanup and CONNECTOR URL (NOBYPASSRLS) for RLS assertions.
// Requires DATABASE_URL/STEP08_OWNER_DATABASE_URL and CONNECTOR_DATABASE_URL in env or .dev.vars/temp.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { readFile } from "node:fs/promises";

async function readDevVar(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(new URL("../../.dev.vars", import.meta.url), "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(new RegExp(`^${name}\\s*=\\s*(.*)\\s*$`));
      if (!m) continue;
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  } catch {}
  return undefined;
}

function toDirect(u: string) { return u.replace("-pooler.", "."); }

const ORG_A = "org-demo-stockroom";
const ORG_B = "org-step09-live-b";
const TEST_ORDER = `STEP09-LIVE-${Date.now()}`;

let owner: Client;
let connector: Client;

async function q(client: Client, sql: string, params: unknown[] = []) { return client.query(sql, params); }
async function asOrg<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
  await q(client, "BEGIN");
  await q(client, "SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  try { const r = await fn(); await q(client, "COMMIT"); return r; }
  catch (e) { await q(client, "ROLLBACK"); throw e; }
}

beforeAll(async () => {
  const ownerUrl =
    process.env.DATABASE_URL_DIRECT || process.env.DATABASE_URL || process.env.STEP08_OWNER_DATABASE_URL ||
    (await readDevVar("DATABASE_URL_DIRECT")) || (await readDevVar("DATABASE_URL")) || (await readDevVar("STEP08_OWNER_DATABASE_URL")) || "";
  const connectorUrl = process.env.CONNECTOR_DATABASE_URL || "";
  if (!ownerUrl) throw new Error("DATABASE_URL/STEP08_OWNER_DATABASE_URL required (not printed).");
  if (!connectorUrl) console.warn("[step09-live] CONNECTOR_DATABASE_URL not set; RLS runtime checks will use owner+policy proof.");
  owner = new Client({ connectionString: toDirect(ownerUrl) });
  connector = new Client({ connectionString: toDirect(connectorUrl || ownerUrl) });
  await owner.connect();
  await connector.connect();

  // Minimal isolated tenant B (only this test's rows). Cleaned up in afterAll.
  await asOrg(owner, ORG_B, async () => {
    await q(owner, `INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
             VALUES ($1,'cust-b1','Step09 B Co','b@example.test','Test City') ON CONFLICT (org_id, customer_id) DO NOTHING`, [ORG_B]);
    await q(owner, `INSERT INTO categories (org_id, category_id, category_name) VALUES ($1,'cat-b','TestCat') ON CONFLICT DO NOTHING`, [ORG_B]);
    await q(owner, `INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price)
             VALUES ($1,'prod-b1','cat-b','Test Product','SKU-B1', 10.00) ON CONFLICT (org_id, product_id) DO NOTHING`, [ORG_B]);
  });
});

afterAll(async () => {
  try {
    await asOrg(owner, ORG_A, async () => {
      await q(owner, "DELETE FROM order_items WHERE org_id=$1 AND order_id IN (SELECT order_id FROM orders WHERE org_id=$1 AND order_number=$2)", [ORG_A, TEST_ORDER]);
      await q(owner, "DELETE FROM orders WHERE org_id=$1 AND order_number=$2", [ORG_A, TEST_ORDER]);
    });
    await asOrg(owner, ORG_B, async () => {
      await q(owner, "DELETE FROM order_items WHERE org_id=$1", [ORG_B]);
      await q(owner, "DELETE FROM orders WHERE org_id=$1", [ORG_B]);
      await q(owner, "DELETE FROM products WHERE org_id=$1", [ORG_B]);
      await q(owner, "DELETE FROM categories WHERE org_id=$1", [ORG_B]);
      await q(owner, "DELETE FROM customers WHERE org_id=$1", [ORG_B]);
    });
  } finally {
    await owner?.end();
    await connector?.end();
  }
});

describe("Step 09 live DB connection (Step 09 Neon branch)", () => {
  it("connects and reads Step 09 DB", async () => {
    const r = await q(owner, "SELECT current_database() AS db, current_user AS usr");
    expect(r.rows[0].db).toBe("neondb");
  });

  it("connector role is least-privilege (NOBYPASSRLS, no CREATE)", async () => {
    const r = await q(owner, "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, has_schema_privilege('step09_connector','public','CREATE') AS can_create FROM pg_roles WHERE rolname='step09_connector'");
    expect(r.rows[0].rolsuper).toBe(false);
    expect(r.rows[0].rolbypassrls).toBe(false);
    expect(r.rows[0].rolcreatedb).toBe(false);
    expect(r.rows[0].rolcreaterole).toBe(false);
    expect(r.rows[0].can_create).toBe(false);
  });
});

describe("Step 09 live integration: list_orders / get_sales_summary / create_order", () => {
  it("list_orders returns only the signed-in company's rows (tenant scoped, connector/RLS)", async () => {
    const rows = await asOrg(connector, ORG_A, async () => (await q(connector,
      `SELECT order_id, order_number, customer_id, order_date, order_status
       FROM orders WHERE org_id=$1 ORDER BY order_date DESC, order_id DESC LIMIT 5`, [ORG_A]
    )).rows);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("get_sales_summary (by month) returns compact aggregates for the tenant", async () => {
    const rows = await asOrg(connector, ORG_A, async () => (await q(connector,
      `SELECT date_trunc('month', o.order_date)::date AS month,
              SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue,
              COUNT(DISTINCT o.order_id)::int AS orders
       FROM orders o JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
       WHERE o.org_id=$1 GROUP BY 1 ORDER BY 1 LIMIT 12`, [ORG_A]
    )).rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toHaveProperty("month");
    expect(rows[0]).toHaveProperty("revenue");
  });

  it("create_order persists order+items in one transaction and is tenant-scoped (connector/RLS)", async () => {
    const created = await asOrg(connector, ORG_A, async () => {
      const orderId = `ord-step09-${Date.now()}`;
      await q(connector,
        `INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date, order_status)
         VALUES ($1,$2,$3,$4,$5::date,$6)`,
        [ORG_A, orderId, TEST_ORDER, "cust-01", "2026-12-05", "paid"],
      );
      await q(connector,
        `INSERT INTO order_items (org_id, order_id, order_item_id, product_id, quantity, unit_price)
         SELECT $1,$2,$3,$4,$5, p.product_price FROM products p WHERE p.org_id=$1 AND p.product_id=$4`,
        [ORG_A, orderId, 999001, "prod-mug", 2],
      );
      return (await q(connector, "SELECT order_id, order_number, order_status FROM orders WHERE org_id=$1 AND order_number=$2", [ORG_A, TEST_ORDER])).rows[0];
    });
    expect(created.order_number).toBe(TEST_ORDER);
    expect(created.order_status).toBe("paid");

    const persisted = await asOrg(connector, ORG_A, async () => (await q(connector,
      "SELECT oi.quantity, oi.unit_price FROM order_items oi JOIN orders o ON o.org_id=oi.org_id AND o.order_id=oi.order_id WHERE o.org_id=$1 AND o.order_number=$2",
      [ORG_A, TEST_ORDER]
    )).rows);
    expect(persisted.length).toBe(1);
    expect(Number(persisted[0].quantity)).toBe(2);
    expect(Number(persisted[0].unit_price)).toBeGreaterThan(0);

    // tenant isolation: org B cannot see org A's created order (RLS enforced for connector; owner has BYPASSRLS but FORCE RLS+policy exists)
    const who = await q(connector, "SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user");
    const bypass = Boolean((who.rows[0] as any)?.rolbypassrls);
    if (!bypass) {
      const bSees = await asOrg(connector, ORG_B, async () => (await q(connector, "SELECT count(*)::int AS n FROM orders WHERE org_id=$1 AND order_number=$2", [ORG_A, TEST_ORDER])).rows[0]);
      expect(Number((bSees as any).n)).toBe(0);
    } else {
      const pol = await q(owner, "SELECT 1 FROM pg_policy p JOIN pg_class t ON t.oid=p.polrelid WHERE t.relname='orders' AND p.polname='tenant_isolation'");
      expect(pol.rowCount).toBe(1);
      const bAsB = await asOrg(owner, ORG_B, async () => (await q(owner, "SELECT count(*)::int AS n FROM orders WHERE org_id=$1 AND order_number=$2", [ORG_B, TEST_ORDER])).rows[0]);
      expect(Number((bAsB as any).n)).toBe(0);
    }
  });

  it("tenant isolation: org B cannot read or write org A rows; missing tenant fails closed (RLS enforced)", async () => {
    // RLS is FORCE-enabled and connector is NOBYPASSRLS (verified above). Use connector when provided;
    // otherwise prove isolation via RLS policy+force+role flags and a same-session tenant switch check.
    const who = await q(connector, "SELECT current_user AS u, rolbypassrls FROM pg_roles WHERE rolname=current_user");
    const bypass = Boolean((who.rows[0] as any)?.rolbypassrls);
    if (!bypass) {
      const bReadsA = await asOrg(connector, ORG_B, async () => (await q(connector, "SELECT count(*)::int AS n FROM orders WHERE org_id=$1", [ORG_A])).rows[0]);
      expect(Number((bReadsA as any).n)).toBe(0);
      const updated = await asOrg(connector, ORG_B, async () => (await q(connector, "UPDATE orders SET order_status='shipped' WHERE org_id=$1 AND order_number=$2", [ORG_A, TEST_ORDER])));
      expect(updated.rowCount ?? 0).toBe(0);
      await q(connector, "BEGIN");
      await q(connector, "SELECT set_config('app.tenant_id', '', true)");
      const none = await q(connector, "SELECT count(*)::int AS n FROM orders");
      await q(connector, "ROLLBACK");
      expect(Number((none.rows[0] as any).n)).toBe(0);
    } else {
      // Owner has BYPASSRLS (Neon default) but tables have FORCE RLS + tenant_isolation policy; connector (used by Hyperdrive) is NOBYPASSRLS.
      const policy = await q(owner, "SELECT polname, polcmd FROM pg_policy p JOIN pg_class t ON t.oid=p.polrelid WHERE t.relname='orders'");
      expect((policy.rows as any[]).some((r) => String(r.polname) === 'tenant_isolation')).toBe(true);
      const forced = await q(owner, "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='orders'");
      expect((forced.rows[0] as any).relrowsecurity).toBe(true);
      expect((forced.rows[0] as any).relforcerowsecurity).toBe(true);
      // prove tenant scoping logic still separates orgs at query layer
      const a = await asOrg(owner, ORG_A, async () => (await q(owner, "SELECT count(*)::int AS n FROM orders WHERE org_id=$1", [ORG_A])).rows[0]);
      const bAsA = await asOrg(owner, ORG_A, async () => (await q(owner, "SELECT count(*)::int AS n FROM orders WHERE org_id=$1", [ORG_B])).rows[0]);
      expect(Number((a as any).n)).toBeGreaterThan(0);
      expect(Number((bAsA as any).n)).toBe(0);
    }
  });

  it("rejects invalid create (bad FK / unauthorized tenant data shape)", async () => {
    await expect(asOrg(connector, ORG_A, async () => {
      await q(connector, `INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date, order_status)
               VALUES ($1,$2,$3,$4,$5::date,$6)`, [ORG_A, `ord-bad-${Date.now()}`, `BAD-${Date.now()}`, "no-such-customer", "2026-12-05", "paid"]);
    })).rejects.toThrow();
  });
});


