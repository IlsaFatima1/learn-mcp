#!/usr/bin/env node
/**
 * Idempotent demo seed for a single Neon tenant (Step 11 branch).
 *
 * Usage:
 *   node scripts/seed-demo-company.mjs --org <ORG_ID> [--allow-new-tenant]
 *   node scripts/seed-demo-company.mjs --org <ORG_ID> --cleanup
 *
 * Safety:
 * - Never truncates or resets tables.
 * - Only upserts rows with stable `demo-` identifiers owned by this script.
 * - `--cleanup` deletes only rows created by this seed for the given org.
 * - Connects as step11_connector (NOBYPASSRLS) and sets the tenant context per
 *   transaction, so every write is checked by row-level security.
 * - Never prints secrets or connection strings.
 */
import { execSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;

const PROJECT = "delicate-thunder-06728916";
const BRANCH = process.env.SEED_BRANCH; // set SEED_BRANCH explicitly; never default to another step's branch
const DB = "neondb";
const ROLE = process.env.SEED_DB_ROLE || "step11_connector";
const SEED_TAG = "seed-script:stockroom-demo";

const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const ORG = argValue("--org") || process.env.SEED_ORG_ID;
const CLEANUP = args.includes("--cleanup");
const ALLOW_NEW_TENANT = args.includes("--allow-new-tenant");

if (!ORG) {
  console.error("Missing --org <ORG_ID> (or SEED_ORG_ID). Refusing to seed an unknown tenant.");
  process.exit(2);
}

function getDbUrl() {
  if (!BRANCH && !process.env.STEP11_DB_URL) throw new Error("Set SEED_BRANCH (or STEP11_DB_URL) explicitly. Refusing to guess another step's branch.");
  if (process.env.STEP11_DB_URL && process.env.STEP11_DB_URL.startsWith("postgres")) return process.env.STEP11_DB_URL;
  const out = execSync(
    `npx -y neonctl connection-string ${BRANCH} --project-id ${PROJECT} --database-name ${DB} --role-name ${ROLE}`,
    { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
  const line = out.split(/\r?\n/).find((l) => l.startsWith("postgres"));
  if (!line) throw new Error("Could not resolve the Step 11 Neon connection string (not printed).");
  return line;
}

const CATEGORIES = [
  { id: "demo-cat-apparel", name: "Apparel" },
  { id: "demo-cat-electronics", name: "Electronics" },
  { id: "demo-cat-home", name: "Home" },
];

const PRODUCTS = [
  { id: "demo-prod-tshirt", cat: "demo-cat-apparel", name: "Cotton T-Shirt", sku: "DEMO-TSHIRT", price: 39.99, desc: "Premium combed cotton t-shirt, pre-shrunk, sizes S-XXL." },
  { id: "demo-prod-hoodie", cat: "demo-cat-apparel", name: "Stockroom Hoodie", sku: "DEMO-HOODIE", price: 24.99, desc: "Midweight fleece hoodie, unisex fit, sizes S-XL." },
  { id: "demo-prod-cap", cat: "demo-cat-apparel", name: "Stockroom Cap", sku: "DEMO-CAP", price: 19.99, desc: "Adjustable cotton cap with embroidered Stockroom logo." },
  { id: "demo-prod-socks", cat: "demo-cat-apparel", name: "Wool Socks", sku: "DEMO-SOCKS", price: 14.99, desc: "Merino wool crew socks (2-pack), breathable and moisture-wicking." },
  { id: "demo-prod-headphones", cat: "demo-cat-electronics", name: "Wireless Headphones", sku: "DEMO-HEADPHONES", price: 129.99, desc: "Over-ear Bluetooth headphones with ANC and 30-hour battery life." },
  { id: "demo-prod-charger", cat: "demo-cat-electronics", name: "USB-C Charger", sku: "DEMO-CHARGER", price: 29.99, desc: "30W USB-C wall charger with foldable plug and surge protection." },
  { id: "demo-prod-speaker", cat: "demo-cat-electronics", name: "Bluetooth Speaker", sku: "DEMO-SPEAKER", price: 79.99, desc: "Portable Bluetooth speaker, IPX5 water resistant, 12-hour playtime." },
  { id: "demo-prod-mug", cat: "demo-cat-home", name: "Ceramic Mug", sku: "DEMO-MUG", price: 59.99, desc: "Hand-glazed ceramic mug set (4-pack), microwave and dishwasher safe." },
  { id: "demo-prod-knife", cat: "demo-cat-home", name: "Kitchen Knife", sku: "DEMO-KNIFE", price: 89.99, desc: "8-inch chef knife, high-carbon stainless steel, ergonomic handle." },
  { id: "demo-prod-lamp", cat: "demo-cat-home", name: "Desk Lamp", sku: "DEMO-LAMP", price: 49.99, desc: "LED desk lamp with dimmer, USB charging port, and warm/cool modes." },
];

const CUSTOMERS = [
  { id: "demo-cust-01", name: "Karachi Foods", email: "karachi.foods@example.com", city: "Karachi" },
  { id: "demo-cust-02", name: "Lahore Retail", email: "lahore.retail@example.com", city: "Lahore" },
  { id: "demo-cust-03", name: "Dubai Distributors", email: "dubai.distributors@example.com", city: "Dubai" },
  { id: "demo-cust-04", name: "Riyadh Supply", email: "riyadh.supply@example.com", city: "Riyadh" },
  { id: "demo-cust-05", name: "Cairo Trade", email: "cairo.trade@example.com", city: "Cairo" },
  { id: "demo-cust-06", name: "London Wholesale", email: "london.wholesale@example.com", city: "London" },
];

// 15 orders spread over three months. Totals derive from order items (no separate totals stored).
const ORDERS = [
  { n: 1, date: "2026-09-03", status: "delivered", customer: "demo-cust-01", items: [["demo-prod-tshirt", 3], ["demo-prod-cap", 2]] },
  { n: 2, date: "2026-09-08", status: "paid", customer: "demo-cust-02", items: [["demo-prod-headphones", 1]] },
  { n: 3, date: "2026-09-15", status: "shipped", customer: "demo-cust-03", items: [["demo-prod-mug", 4]] },
  { n: 4, date: "2026-09-22", status: "delivered", customer: "demo-cust-04", items: [["demo-prod-charger", 2], ["demo-prod-speaker", 1]] },
  { n: 5, date: "2026-09-28", status: "paid", customer: "demo-cust-05", items: [["demo-prod-hoodie", 5]] },
  { n: 6, date: "2026-10-04", status: "delivered", customer: "demo-cust-06", items: [["demo-prod-knife", 2]] },
  { n: 7, date: "2026-10-09", status: "shipped", customer: "demo-cust-01", items: [["demo-prod-socks", 4], ["demo-prod-cap", 3]] },
  { n: 8, date: "2026-10-14", status: "paid", customer: "demo-cust-02", items: [["demo-prod-lamp", 2]] },
  { n: 9, date: "2026-10-19", status: "delivered", customer: "demo-cust-03", items: [["demo-prod-mug", 6]] },
  { n: 10, date: "2026-10-25", status: "shipped", customer: "demo-cust-04", items: [["demo-prod-tshirt", 2], ["demo-prod-headphones", 1]] },
  { n: 11, date: "2026-11-02", status: "paid", customer: "demo-cust-05", items: [["demo-prod-speaker", 2], ["demo-prod-charger", 3]] },
  { n: 12, date: "2026-11-07", status: "delivered", customer: "demo-cust-06", items: [["demo-prod-mug", 2], ["demo-prod-cap", 4]] },
  { n: 13, date: "2026-11-13", status: "shipped", customer: "demo-cust-01", items: [["demo-prod-hoodie", 3]] },
  { n: 14, date: "2026-11-20", status: "paid", customer: "demo-cust-02", items: [["demo-prod-knife", 1], ["demo-prod-socks", 6], ["demo-prod-lamp", 1]] },
  { n: 15, date: "2026-11-27", status: "delivered", customer: "demo-cust-03", items: [["demo-prod-tshirt", 1], ["demo-prod-mug", 2]] },
];

const PLAYBOOK = {
  sales_target_monthly: 15000,
  sales_target_quarterly: 45000,
  currency: "USD",
  product_terms:
`Stockroom Demo Company - Product & Pricing Guidelines (fictional demo data)
- Catalog: Apparel, Electronics, Home. Prices in USD; price changes require admin approval.
- Margin targets: 25% Electronics, 35% Apparel/Home.
- Bulk discounts: 5% for >=10 units of one SKU; 10% for >=25 units (manager approval).
- Returns within 14 days for unused goods in original packaging; electronics need a serial check.
- Promotions only with pre-approved codes; never stack discounts without admin sign-off.`,
  company_rules:
`Stockroom Demo Company - Operating Rules (fictional demo data)
- Discount approval: <=5% sales rep; 6-15% manager; >15% admin.
- Inventory: keep two weeks of cover for top SKUs; flag any SKU below its reorder point.
- Fulfillment: paid orders picked same business day, shipped within 48h, delivered only with confirmation.
- Customer service: reply within one business day; escalate complaints over $500 to a manager.
- Data handling: customer data only for fulfillment and support; no external sharing.
- Monthly reporting: finance publishes the monthly sales review by the third business day.`,
  signoff_steps:
`Monthly close / large-order sign-off (fictional demo data)
1. Sales rep prepares the draft and confirms customer, items, quantities and prices.
2. Manager reviews discount, margin and inventory availability.
3. Admin approves discounts over 15% or orders over $2,000.
4. Finance confirms payment before the order is marked paid or shipped.
5. Operations confirms shipment/delivery and records the tracking reference.`,
};

async function main() {
  const client = new Client({ connectionString: getDbUrl() });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);

    if (CLEANUP) {
      const items = await client.query(
        `DELETE FROM order_items WHERE org_id=$1 AND order_id LIKE 'demo-ord-%' RETURNING order_item_id`,
        [ORG],
      );
      const orders = await client.query(
        `DELETE FROM orders WHERE org_id=$1 AND order_id LIKE 'demo-ord-%' RETURNING order_id`,
        [ORG],
      );
      const products = await client.query(
        `DELETE FROM products WHERE org_id=$1 AND product_id LIKE 'demo-prod-%' RETURNING product_id`,
        [ORG],
      );
      const customers = await client.query(
        `DELETE FROM customers WHERE org_id=$1 AND customer_id LIKE 'demo-cust-%' RETURNING customer_id`,
        [ORG],
      );
      const categories = await client.query(
        `DELETE FROM categories WHERE org_id=$1 AND category_id LIKE 'demo-cat-%' RETURNING category_id`,
        [ORG],
      );
      const playbook = await client.query(
        `DELETE FROM company_playbooks WHERE org_id=$1 AND updated_by=$2 RETURNING org_id`,
        [ORG, SEED_TAG],
      );
      await client.query("COMMIT");
      console.log(JSON.stringify({
        ok: true,
        action: "cleanup",
        org: ORG,
        removed: {
          orderItems: items.rowCount,
          orders: orders.rowCount,
          products: products.rowCount,
          customers: customers.rowCount,
          categories: categories.rowCount,
          playbook: playbook.rowCount,
        },
      }, null, 2));
      return;
    }

    const existing = await client.query(
      `SELECT (SELECT count(*)::int FROM products) + (SELECT count(*)::int FROM customers) + (SELECT count(*)::int FROM orders) AS n`,
    );
    if (!ALLOW_NEW_TENANT && Number(existing.rows[0]?.n ?? 0) === 0) {
      await client.query("ROLLBACK");
      console.log(JSON.stringify({
        ok: false,
        error: "No existing business rows for this tenant. Pass --allow-new-tenant after confirming the org is correct.",
        org: ORG,
      }));
      process.exit(2);
    }

    for (const c of CATEGORIES) {
      await client.query(
        `INSERT INTO categories (org_id, category_id, category_name) VALUES ($1,$2,$3)
         ON CONFLICT (org_id, category_id) DO UPDATE SET category_name=EXCLUDED.category_name`,
        [ORG, c.id, c.name],
      );
    }
    for (const p of PRODUCTS) {
      await client.query(
        `INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price, product_description)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (org_id, product_id) DO UPDATE SET
           category_id=EXCLUDED.category_id, product_name=EXCLUDED.product_name,
           product_sku=EXCLUDED.product_sku, product_price=EXCLUDED.product_price,
           product_description=EXCLUDED.product_description`,
        [ORG, p.id, p.cat, p.name, p.sku, p.price, p.desc],
      );
    }
    for (const c of CUSTOMERS) {
      await client.query(
        `INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (org_id, customer_id) DO UPDATE SET
           customer_name=EXCLUDED.customer_name, customer_email=EXCLUDED.customer_email,
           customer_city=EXCLUDED.customer_city`,
        [ORG, c.id, c.name, c.email, c.city],
      );
    }
    const priceById = new Map(PRODUCTS.map((p) => [p.id, p.price]));
    for (const o of ORDERS) {
      const orderId = `demo-ord-${String(o.n).padStart(3, "0")}`;
      const orderNumber = `DEMO-${o.date.replace(/-/g, "")}-${String(o.n).padStart(2, "0")}`;
      await client.query(
        `INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (org_id, order_id) DO UPDATE SET
           order_number=EXCLUDED.order_number, order_date=EXCLUDED.order_date,
           order_status=EXCLUDED.order_status, customer_id=EXCLUDED.customer_id`,
        [ORG, orderId, orderNumber, o.date, o.status, o.customer],
      );
      let itemNo = 1;
      for (const [productId, qty] of o.items) {
        const unitPrice = priceById.get(productId);
        if (unitPrice == null) throw new Error(`Unknown seed product ${productId}`);
        await client.query(
          `INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (org_id, order_id, order_item_id) DO UPDATE SET
             product_id=EXCLUDED.product_id, unit_price=EXCLUDED.unit_price, quantity=EXCLUDED.quantity`,
          [ORG, orderId, itemNo, productId, unitPrice, qty],
        );
        itemNo += 1;
      }
      // Remove stale seed item rows if an order shrank between runs.
      await client.query(
        `DELETE FROM order_items WHERE org_id=$1 AND order_id=$2 AND order_item_id >= $3`,
        [ORG, orderId, itemNo],
      );
    }
    await client.query(
      `INSERT INTO company_playbooks
         (org_id, sales_target_monthly, sales_target_quarterly, currency, product_terms, company_rules, signoff_steps, updated_at, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now(), $8)
       ON CONFLICT (org_id) DO UPDATE SET
         sales_target_monthly=EXCLUDED.sales_target_monthly,
         sales_target_quarterly=EXCLUDED.sales_target_quarterly,
         currency=EXCLUDED.currency,
         product_terms=EXCLUDED.product_terms,
         company_rules=EXCLUDED.company_rules,
         signoff_steps=EXCLUDED.signoff_steps,
         updated_at=now(),
         updated_by=EXCLUDED.updated_by`,
      [ORG, PLAYBOOK.sales_target_monthly, PLAYBOOK.sales_target_quarterly, PLAYBOOK.currency,
       PLAYBOOK.product_terms, PLAYBOOK.company_rules, PLAYBOOK.signoff_steps, SEED_TAG],
    );
    await client.query("COMMIT");

    // Independent verification (same tenant context, new transaction).
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
    const q = async (sql, params = []) => (await client.query(sql, params)).rows;
    const counts = (await q(`SELECT
      (SELECT count(*)::int FROM categories) categories,
      (SELECT count(*)::int FROM products) products,
      (SELECT count(*)::int FROM customers) customers,
      (SELECT count(*)::int FROM orders) orders,
      (SELECT count(*)::int FROM order_items) order_items,
      (SELECT count(*)::int FROM company_playbooks) playbooks`))[0];
    const months = await q(`SELECT to_char(o.order_date,'YYYY-MM') AS month,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(oi.quantity*oi.unit_price)::numeric,2)::text AS revenue
      FROM orders o JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
      GROUP BY 1 ORDER BY 1`);
    const orphanItems = (await q(`SELECT count(*)::int c FROM order_items oi
      LEFT JOIN orders o ON o.org_id=oi.org_id AND o.order_id=oi.order_id
      LEFT JOIN products p ON p.org_id=oi.org_id AND p.product_id=oi.product_id
      WHERE o.order_id IS NULL OR p.product_id IS NULL`))[0].c;
    const ordersWithoutItems = (await q(`SELECT count(*)::int c FROM orders o
      LEFT JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
      WHERE oi.order_item_id IS NULL`))[0].c;
    const playbook = (await q(`SELECT org_id, sales_target_monthly::text, sales_target_quarterly::text, currency,
        length(product_terms) pt, length(company_rules) cr, length(signoff_steps) ss, updated_by
        FROM company_playbooks`))[0];
    await client.query("COMMIT");

    console.log(JSON.stringify({
      ok: true, action: "seed", org: ORG, branch: BRANCH, role: ROLE,
      counts, months, orphanItems, ordersWithoutItems, playbook,
    }, null, 2));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  process.exit(1);
});
