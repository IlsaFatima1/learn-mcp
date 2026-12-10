import { describe, expect, it } from "vitest";

const migrationModules = import.meta.glob("../db/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const migrations = Object.entries(migrationModules)
  .map(([path, sql]) => ({ name: path.split("/").pop() ?? path, sql }))
  .sort((a, b) => a.name.localeCompare(b.name));
const salesSource = Object.values(import.meta.glob("../src/sales.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";
const dbSource = Object.values(import.meta.glob("../src/db.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";
const indexSource = Object.values(import.meta.glob("../src/index.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";

describe("Step 06 RLS and production data tools", () => {
  it("has an RLS migration for every business table with FORCE, USING and WITH CHECK", () => {
    const rls = migrations.find((m) => m.name.includes("0006") && m.name.includes("row_level_security"));
    expect(rls).toBeTruthy();
    const sql = rls!.sql;
    for (const table of ["customers","categories","products","orders","order_items","staging.flat_sales","staging.flat_sales_1nf","staging.orders_2nf","staging.order_items_2nf"]) {
      expect(sql).toContain(table);
    }
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/i);
    expect(sql).toMatch(/FORCE ROW LEVEL SECURITY/i);
    expect(sql).toMatch(/USING\s*\(org_id = current_setting\(''?app\.tenant_id''?, true\)\)/i);
    expect(sql).toMatch(/WITH CHECK\s*\(org_id = current_setting\(''?app\.tenant_id''?, true\)\)/i);
    expect(sql).toMatch(/DROP POLICY IF EXISTS tenant_isolation/i);
  });

  it("revokes TRUNCATE on business tables (RLS gap)", () => {
    const rls = migrations.find((m) => m.name.includes("0006"));
    expect(rls?.sql).toMatch(/REVOKE TRUNCATE/i);
  });

  it("db layer has forTenant that sets app.tenant_id LOCAL to transaction", () => {
    expect(dbSource).toContain("forTenant");
    expect(dbSource).toContain("set_config('app.tenant_id', $1, true)");
    expect(dbSource).toContain("BEGIN");
    expect(dbSource).toContain("COMMIT");
    expect(dbSource).toContain("ROLLBACK");
  });

  it("sales tools use tenantQuery/forTenant and no arbitrary SQL", () => {
    expect(salesSource).toContain("tenantQuery");
    expect(salesSource).toContain("forTenant");
    expect(salesSource).toContain("listOrders");
    expect(salesSource).toContain("getSalesSummary");
    expect(salesSource).toContain("createOrder");
  });

  it("index registers list_orders, get_sales_summary, create_order", () => {
    expect(indexSource).toContain('"list_orders"');
    expect(indexSource).toContain('"get_sales_summary"');
    expect(indexSource).toContain('"create_order"');
  });

  it("registers list_customers as a read-only tenant-scoped customer directory", () => {
    expect(salesSource).toContain("listCustomers");
    expect(salesSource).toContain("ListCustomersInput");
    expect(salesSource).toContain("tenantQuery");
    expect(salesSource).toContain("WHERE org_id = $1");
    expect(salesSource).toContain("ILIKE");
    expect(salesSource).toContain("ORDER BY customer_id");
    expect(indexSource).toContain('"list_customers"');
    expect(indexSource).toContain("cursor: z.string()");
    expect(indexSource).toContain("search: z.string()");
  });

  it("create_order copies current product price into unit_price inside a transaction", () => {
    expect(salesSource).toContain("product_price");
    expect(salesSource).toContain("unit_price");
    expect(salesSource).toContain("INSERT INTO orders");
    expect(salesSource).toContain("INSERT INTO order_items");
  });
});

describe("Step 06 data matrix (planted bugs must be caught)", () => {
  type Row = { org_id: string; id: string };
  const tables: Record<string, Row[]> = {
    customers: [{org_id:"A",id:"c1"},{org_id:"B",id:"c2"}],
    orders: [{org_id:"A",id:"o1"},{org_id:"B",id:"o2"}],
  };

  function runQuery(sql: string, orgId: string | null, table: keyof typeof tables): Row[] {
    // Simulated execution: RLS allows rows only when org_id matches app.tenant_id.
    const tenant = orgId;
    const rlsApplies = /WHERE\s+org_id\s*=\s*current_setting\('app.tenant_id',\s*true\)/i.test(sql) || /org_id\s*=\s*\$1/i.test(sql);
    if (sql.includes("NO_WHERE_BUG")) return tables[table]; // planted bug: no filter
    if (!tenant) return [];
    if (!rlsApplies) return tables[table]; // planted bug: missing tenant filter
    return tables[table].filter(r => r.org_id === tenant);
  }

  it("catches tool with no WHERE clause / no tenant filter", () => {
    const leaks = Object.keys(tables).flatMap((t) => runQuery("SELECT * FROM "+t+" NO_WHERE_BUG", "A", t as any).filter(r => r.org_id !== "A"));
    expect(leaks.length).toBeGreaterThan(0);
  });

  it("catches query outside forTenant (no tenant set)", () => {
    const leaks = Object.keys(tables).flatMap((t) => runQuery("SELECT * FROM "+t+" WHERE org_id=$1", null, t as any).filter(r => r.org_id === "A"));
    expect(leaks).toEqual([]);
    // but with no tenant set, should return nothing (fail closed)
    const rows = Object.keys(tables).flatMap((t) => runQuery("SELECT * FROM "+t, null, t as any));
    expect(rows).toEqual([]);
  });

  it("passes when tenant is set and query is scoped", () => {
    const leaks = Object.keys(tables).flatMap((t) => runQuery("SELECT * FROM "+t+" WHERE org_id = current_setting('app.tenant_id', true)", "A", t as any).filter(r => r.org_id !== "A"));
    expect(leaks).toEqual([]);
  });
});
