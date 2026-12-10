// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

/**
 * LOCAL-ONLY integration harness for Step 13 (same pattern as step 12).
 * - Requires LOCAL_PG_URL pointing at localhost/127.0.0.1/::1.
 * - Optional LOCAL_PG_CONNECTOR_URL (NOBYPASSRLS role) for the RLS assertions.
 * - Creates a disposable database, applies db/migrations/0001-0013, then runs the
 *   real SQL paths from src/reports.ts. NEVER connects to Neon or any remote host.
 */

const LOCAL_URL = process.env.LOCAL_PG_URL ?? "";
const CONNECTOR_URL = process.env.LOCAL_PG_CONNECTOR_URL ?? "";
function isLocal(url: string): boolean {
  try { const u = new URL(url); return ["localhost", "127.0.0.1", "::1"].includes(u.hostname); } catch { return false; }
}
const canRun = Boolean(LOCAL_URL) && isLocal(LOCAL_URL);
const canRunRls = canRun && Boolean(CONNECTOR_URL) && isLocal(CONNECTOR_URL);
const describeMaybe = canRun ? describe : describe.skip;
const describeRls = canRunRls ? describe : describe.skip;

function dbUrl(base: string, db: string): string { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); }

async function q(conn: string, sql: string, params: unknown[] = []) {
  const c = new Client({ connectionString: conn });
  await c.connect();
  try { return await c.query(sql, params as any[]); } finally { await c.end(); }
}

async function runMigrations(connectionString: string) {
  const dir = path.resolve(process.cwd(), "db/migrations");
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name=$1", [file]);
      if ((applied.rowCount ?? 0) > 0) continue;
      const sqlText = (await fs.readFile(path.join(dir, file), "utf8")).replace(/^\uFEFF/, "");
      await client.query("BEGIN");
      try { await client.query(sqlText); await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]); await client.query("COMMIT"); }
      catch (e) { await client.query("ROLLBACK"); throw e; }
    }
  } finally { await client.end(); }
}

const suffix = crypto.randomUUID().slice(0, 8);
const testDb = `step13_test_${suffix}`;
let ownerUrl = "";

describeMaybe("Step 13 local postgres integration (disposable localhost only)", () => {
  beforeAll(async () => {
    await q(LOCAL_URL, `CREATE DATABASE ${testDb}`);
    ownerUrl = dbUrl(LOCAL_URL, testDb);
    await runMigrations(ownerUrl);
    vi.resetModules();
    vi.doMock("cloudflare:workers", () => ({
      env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl } },
    }));
    // Seed the tenant's business rows inside a tenant transaction (RLS is forced).
    const c = new Client({ connectionString: ownerUrl });
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id','orgA',true)");
      await c.query(`INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
        VALUES ('orgA','c1','C1','c1@example.com','X') ON CONFLICT DO NOTHING`);
      await c.query(`INSERT INTO categories (org_id, category_id, category_name) VALUES ('orgA','cat1','Cat') ON CONFLICT DO NOTHING`);
      await c.query(`INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price)
        VALUES ('orgA','p1','cat1','P1','SKU1',10) ON CONFLICT DO NOTHING`);
      await c.query(`INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
        VALUES ('orgA','o1','O1','2026-05-01','paid','c1'), ('orgA','o2','O2','2026-06-01','paid','c1')`);
      await c.query(`INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
        VALUES ('orgA','o1',1,'p1',10,2), ('orgA','o2',1,'p1',10,3)`);
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { await c.end(); }
  }, 180000);

  afterAll(async () => {
    await q(LOCAL_URL, `DROP DATABASE IF EXISTS ${testDb} WITH (FORCE)`).catch(() => {});
  });

  it("applies 0013 with forced RLS on both report tables", async () => {
    const cols = await q(ownerUrl, `SELECT column_name FROM information_schema.columns WHERE table_name='sales_reports' ORDER BY ordinal_position`);
    expect(cols.rows.map((r: any) => r.column_name)).toContain("totals_json");
    const rel = await q(ownerUrl, `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('sales_reports','sales_report_rollups') ORDER BY relname`);
    expect(rel.rows).toEqual([
      { relname: "sales_report_rollups", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "sales_reports", relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const policies = await q(ownerUrl, `SELECT tablename FROM pg_policies WHERE tablename IN ('sales_reports','sales_report_rollups') ORDER BY tablename`);
    expect(policies.rows).toHaveLength(2);
  });

  it("persists a report, replaces page rollups idempotently and publishes once", async () => {
    const mod = await import("../../src/reports");
    const tenant = { orgId: "orgA", userId: "userA", tier: "shared" as const, databaseBinding: null };

    const created = await mod.createReport(tenant, { reportId: "rep-int-1", year: 2026, requestId: "req-int" });
    expect(created).toMatchObject({ reportId: "rep-int-1", status: "running", userId: "userA" });
    // Duplicate start of the same run id is a no-op, not a second row.
    await mod.createReport(tenant, { reportId: "rep-int-1", year: 2026, requestId: "req-int" });
    expect(await mod.getLatestReport(tenant)).toMatchObject({ reportId: "rep-int-1" });

    const rows = [
      { order_id: "o1", order_number: "O1", order_date: "2026-05-01", customer_id: "c1", customer_name: "C1", product_id: "p1", product_name: "P1", quantity: 2, unit_price: 10 },
      { order_id: "o2", order_number: "O2", order_date: "2026-06-01", customer_id: "c1", customer_name: "C1", product_id: "p1", product_name: "P1", quantity: 3, unit_price: 10 },
    ];
    const page = mod.computePageRollups(rows);

    // Same page twice: upsert-by-replace, so a retried step never double counts.
    await mod.replacePageRollups(tenant, "rep-int-1", 0, page);
    await mod.replacePageRollups(tenant, "rep-int-1", 0, page);

    const rollups = await mod.loadRollups(tenant, "rep-int-1");
    expect(rollups.filter((r) => r.dimension === "total")).toHaveLength(1);
    const totals = mod.summarizeRollups(rollups, { year: 2026, pages: 1, truncated: false, generatedAt: "2027-01-01T00:00:00.000Z" });
    expect(totals).toMatchObject({ revenue: 50, orders: 2, units: 5 });
    expect(totals.months.map((m) => m.month)).toEqual(["2026-05", "2026-06"]);

    await mod.markReportAwaitingApproval(tenant, "rep-int-1", totals);
    expect((await mod.getReport(tenant, "rep-int-1"))?.status).toBe("awaiting_approval");
    expect((await mod.publishReport(tenant, "rep-int-1", "adminA"))?.status).toBe("published");
    expect((await mod.publishReport(tenant, "rep-int-1", "adminA"))?.status).toBe("published");
  });

  it("reads the real orders table through the paged query", async () => {
    const mod = await import("../../src/reports");
    const tenant = { orgId: "orgA", userId: "userA", tier: "shared" as const, databaseBinding: null };
    expect(await mod.countReportOrders(tenant, 2026)).toBe(2);
    const firstPage = await mod.loadOrderPage(tenant, 2026, 0, 500);
    expect(firstPage).toHaveLength(2);
    expect(firstPage.map((r) => r.order_id).sort()).toEqual(["o1", "o2"]);
    expect(await mod.loadOrderPage(tenant, 2025, 0, 500)).toHaveLength(0);
  });

  it("does not let another tenant see a report", async () => {
    const mod = await import("../../src/reports");
    const other = { orgId: "orgB", userId: "userB", tier: "shared" as const, databaseBinding: null };
    expect(await mod.getReport(other, "rep-int-1")).toBeNull();
    expect(await mod.getLatestReport(other)).toBeNull();
  });

  describeRls("RLS as a NOBYPASSRLS connector role", () => {
    it("shows orgB zero rows and orgA only its own report", async () => {
      const connectorUrl = dbUrl(CONNECTOR_URL, testDb);
      const who = await q(connectorUrl, `SELECT current_user AS u, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass`);
      expect(who.rows[0].bypass).toBe(false);
      const roleName = String(who.rows[0].u).replace(/"/g, '""');
      await q(ownerUrl, `GRANT SELECT ON sales_reports, sales_report_rollups TO "${roleName}"`);

      const c = new Client({ connectionString: connectorUrl });
      await c.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.tenant_id','orgB',true)");
        const other = await c.query("SELECT count(*)::int AS n FROM sales_reports");
        expect(other.rows[0].n).toBe(0);
        await c.query("ROLLBACK");

        await c.query("BEGIN");
        await c.query("SELECT set_config('app.tenant_id','orgA',true)");
        const own = await c.query("SELECT count(*)::int AS n FROM sales_reports");
        expect(own.rows[0].n).toBe(1);
        await c.query("COMMIT");
      } finally { await c.end(); }
    });
  });
});
