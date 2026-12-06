// @vitest-environment node
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { BUSINESS_QUESTIONS } from "../src/sales";

const migrationModules = import.meta.glob("../db/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const migrationEntries = Object.entries(migrationModules)
  .map(([path, sql]) => ({ name: path.split("/").pop() ?? path, sql }))
  .sort((a, b) => a.name.localeCompare(b.name));

const migrateSource = Object.values(
  import.meta.glob("../scripts/migrate.mjs", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0] ?? "";

const seedSource = Object.values(
  import.meta.glob("../scripts/seed.mjs", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0] ?? "";

const salesSource = Object.values(
  import.meta.glob("../src/sales.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0] ?? "";

function migrationNames(): string[] {
  return migrationEntries.map((entry) => entry.name);
}

function migrationSql(name: string): string {
  const entry = migrationEntries.find((item) => item.name === name);
  if (!entry) throw new Error(`Missing migration ${name}`);
  return entry.sql;
}

describe("Step 05 migrations (carried into Step 06)", () => {
  it("orders migrations numerically", () => {
    const names = migrationNames();
    expect(names).toEqual([...names].sort());
    expect(names[0]).toBe("0001_staging_flat_sales.sql");
    expect(names).toContain("0002_1nf_atomic_values.sql");
    expect(names).toContain("0003_2nf_remove_partial_dependencies.sql");
    expect(names).toContain("0004_3nf_remove_transitive_dependencies.sql");
    expect(names).toContain("0005_seed_demo_company.sql");
  });

  it("records successfully applied migrations in schema_migrations", () => {
    expect(migrateSource).toContain("schema_migrations");
    expect(migrateSource).toContain("CREATE TABLE IF NOT EXISTS schema_migrations");
    expect(migrateSource).toContain("ON CONFLICT");
  });

  it("creates staging.flat_sales with org_id, repeating groups and order-line fields", () => {
    const sql = migrationSql("0001_staging_flat_sales.sql");
    expect(sql).toContain("CREATE TABLE staging.flat_sales");
    expect(sql).toContain("org_id text NOT NULL");
    expect(sql).toContain("customer_name");
    expect(sql).toContain("customer_email");
    expect(sql).toContain("customer_city");
    expect(sql).toContain("product_name");
    expect(sql).toContain("category_name");
    expect(sql).toContain("unit_price");
    expect(sql).toContain("order_total");
    expect(sql).toContain("products_cell");
    expect(sql).toContain("CHECK (quantity > 0)");
    expect(sql).toContain("CHECK (unit_price >= 0)");
  });

  it("loads one year of realistic sales data", () => {
    const sql = migrationSql("0001_staging_flat_sales.sql");
    expect(sql).toContain("generate_series(0, 364)");
    expect(sql).toContain("org-demo-stockroom");
    expect(sql).toContain("2025-01-01");
  });

  it("demonstrates actual 1NF progression with atomic values and no repeating groups", () => {
    const sql = migrationSql("0002_1nf_atomic_values.sql");
    expect(sql).toContain("staging.flat_sales_1nf");
    expect(sql).not.toContain("products_cell");
    expect(sql).toContain("PRIMARY KEY (org_id, order_id, order_item_id)");
  });

  it("demonstrates actual 2NF progression by removing partial dependencies", () => {
    const sql = migrationSql("0003_2nf_remove_partial_dependencies.sql");
    expect(sql).toContain("staging.orders_2nf");
    expect(sql).toContain("staging.order_items_2nf");
    expect(sql).toContain("PRIMARY KEY (org_id, order_id)");
    expect(sql).toContain("PRIMARY KEY (org_id, order_id, order_item_id)");
    expect(sql).toContain("FOREIGN KEY (org_id, order_id)");
  });

  it("demonstrates actual 3NF progression by removing transitive dependencies", () => {
    const sql = migrationSql("0004_3nf_remove_transitive_dependencies.sql");
    expect(sql).toContain("CREATE TABLE customers");
    expect(sql).toContain("CREATE TABLE categories");
    expect(sql).toContain("CREATE TABLE products");
    expect(sql).toContain("CREATE TABLE orders");
    expect(sql).toContain("CREATE TABLE order_items");
  });

  it("final 3NF tables have org_id in keys, constraints and cross-company-safe foreign keys", () => {
    const sql = migrationSql("0004_3nf_remove_transitive_dependencies.sql");
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(sql).toContain(`CREATE TABLE ${table}`);
    }
    expect(sql).toContain("org_id text NOT NULL");
    expect(sql).toContain("PRIMARY KEY (org_id, customer_id)");
    expect(sql).toContain("PRIMARY KEY (org_id, category_id)");
    expect(sql).toContain("PRIMARY KEY (org_id, product_id)");
    expect(sql).toContain("PRIMARY KEY (org_id, order_id)");
    expect(sql).toContain("PRIMARY KEY (org_id, order_id, order_item_id)");
    expect(sql).toContain("FOREIGN KEY (org_id, customer_id)");
    expect(sql).toContain("FOREIGN KEY (org_id, category_id)");
    expect(sql).toContain("FOREIGN KEY (org_id, product_id)");
    expect(sql).toContain("FOREIGN KEY (org_id, order_id)");
    expect(sql).toContain("NOT NULL");
    expect(sql).toContain("CHECK");
    expect(sql).toContain("UNIQUE");
  });

  it("keeps unit_price on order_items as a deliberate historical price snapshot", () => {
    const sql = migrationSql("0004_3nf_remove_transitive_dependencies.sql");
    expect(sql).toContain("unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0)");
    expect(sql).toContain("product_price");
  });

  it("seeds a demo company without assuming a user or organization ID", () => {
    const sql = migrationSql("0005_seed_demo_company.sql");
    expect(sql).toContain("org-demo-stockroom");
    expect(sql).not.toContain("authenticated");
    expect(sql).not.toContain("user-a");
  });

  it("seed script copies sample data into an explicitly supplied organization", () => {
    expect(seedSource).toContain("ORG_ID");
    expect(seedSource).toContain("org-demo-stockroom");
    expect(seedSource).toContain("ON CONFLICT");
    expect(seedSource).not.toContain("userId");
  });
});

describe("Step 05 fixed SQL and tenant scoping (carried into Step 06)", () => {
  it("supports exactly ten named business questions", () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    expect(BUSINESS_QUESTIONS).toEqual([
      "monthly_revenue",
      "top_products",
      "best_customers",
      "category_revenue",
      "average_order_value",
      "orders_by_city",
      "product_sales_trend",
      "recent_orders",
      "repeat_customers",
      "customer_lifetime_value",
    ]);
  });

  it("uses no arbitrary SQL input and scopes normalized queries to org_id=$1", () => {
    expect(salesSource).not.toContain("question: z.string");
    expect(salesSource).not.toContain("sql: z.string");
    expect(salesSource).toContain("WHERE o.org_id = $1");
    expect(salesSource).toContain("WHERE oi.org_id = $1");
    expect(salesSource).toContain("WHERE org_id = $1");
    expect(salesSource).toContain("[ref.orgId]");
    expect(salesSource).toContain("tenantQuery");
  });

  it("scopes flat and normalized compare_designs queries to org_id=$1", () => {
    expect(salesSource).toContain("FROM staging.flat_sales");
    expect(salesSource).toContain("WHERE org_id = $1");
    expect(salesSource).toContain("tenantQuery<SqlRowLike>(ref, FLAT_SQL[question], [ref.orgId])");
    expect(salesSource).toContain("tenantQuery<SqlRowLike>(ref, NORMALIZED_SQL[question], [ref.orgId])");
  });

  it("does not allow cross-company references in final 3NF schema", () => {
    const sql = migrationSql("0004_3nf_remove_transitive_dependencies.sql");
    expect(sql).toContain("REFERENCES customers (org_id, customer_id)");
    expect(sql).toContain("REFERENCES categories (org_id, category_id)");
    expect(sql).toContain("REFERENCES products (org_id, product_id)");
    expect(sql).toContain("REFERENCES orders (org_id, order_id)");
  });
});
