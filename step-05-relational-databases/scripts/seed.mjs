import { Pool } from "@neondatabase/serverless";
import { readFile } from "node:fs/promises";

const DEMO_ORG_ID = "org-demo-stockroom";

async function readDevVar(name) {
  try {
    const text = await readFile(new URL("../.dev.vars", import.meta.url), "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(new RegExp(`^${name}\\s*=\\s*(.*)\\s*$`));
      if (!match) continue;
      let value = match[1].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      return value;
    }
  } catch {
    // .dev.vars is optional; environment variables are preferred.
  }
  return undefined;
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function toDirectConnectionString(connectionString) {
  return connectionString.replace("-pooler.", ".");
}

const orgId =
  arg("--org-id") ??
  process.env.ORG_ID ??
  process.env.TARGET_ORG_ID;

if (!orgId) {
  throw new Error("Supply --org-id <Better Auth organization id> or ORG_ID. No organization ID is assumed.");
}

const databaseUrl =
  process.env.DATABASE_URL_DIRECT ??
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DATABASE_URL ??
  (await readDevVar("DATABASE_URL_DIRECT")) ??
  (await readDevVar("DATABASE_URL_UNPOOLED")) ??
  (await readDevVar("DATABASE_URL"));

if (!databaseUrl) {
  throw new Error("DATABASE_URL_DIRECT, DATABASE_URL_UNPOOLED, or DATABASE_URL must be set. No connection value is printed.");
}

const pool = new Pool({ connectionString: toDirectConnectionString(databaseUrl) });
const client = await pool.connect();

try {
  await client.query("BEGIN");

  await client.query(
    `
      INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
      SELECT $1, customer_id, customer_name, customer_email, customer_city
      FROM customers
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO categories (org_id, category_id, category_name)
      SELECT $1, category_id, category_name
      FROM categories
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price)
      SELECT $1, product_id, category_id, product_name, product_sku, product_price
      FROM products
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
      SELECT $1, order_id, order_number, order_date, order_status, customer_id
      FROM orders
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
      SELECT $1, order_id, order_item_id, product_id, unit_price, quantity
      FROM order_items
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO staging.flat_sales (
        org_id, order_id, order_number, order_date, order_status, order_item_id,
        order_total, order_details, customer_id, customer_name, customer_email, customer_city,
        category_id, category_name, product_id, product_name, product_sku,
        product_price, unit_price, quantity, products_cell
      )
      SELECT $1, order_id, order_number, order_date, order_status, order_item_id,
        order_total, order_details, customer_id, customer_name, customer_email, customer_city,
        category_id, category_name, product_id, product_name, product_sku,
        product_price, unit_price, quantity, products_cell
      FROM staging.flat_sales
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO staging.flat_sales_1nf (
        org_id, order_id, order_number, order_date, order_status, order_item_id,
        order_total, order_details, customer_id, customer_name, customer_email, customer_city,
        category_id, category_name, product_id, product_name, product_sku,
        product_price, unit_price, quantity
      )
      SELECT $1, order_id, order_number, order_date, order_status, order_item_id,
        order_total, order_details, customer_id, customer_name, customer_email, customer_city,
        category_id, category_name, product_id, product_name, product_sku,
        product_price, unit_price, quantity
      FROM staging.flat_sales_1nf
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO staging.orders_2nf (
        org_id, order_id, order_number, order_date, order_status, order_total, order_details,
        customer_id, customer_name, customer_email, customer_city
      )
      SELECT $1, order_id, order_number, order_date, order_status, order_total, order_details,
        customer_id, customer_name, customer_email, customer_city
      FROM staging.orders_2nf
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query(
    `
      INSERT INTO staging.order_items_2nf (
        org_id, order_id, order_item_id, product_id, product_name, category_id, category_name,
        product_price, product_sku, unit_price, quantity
      )
      SELECT $1, order_id, order_item_id, product_id, product_name, category_id, category_name,
        product_price, product_sku, unit_price, quantity
      FROM staging.order_items_2nf
      WHERE org_id = $2
      ON CONFLICT DO NOTHING
    `,
    [orgId, DEMO_ORG_ID],
  );

  await client.query("COMMIT");
  console.log(`Seeded Step 05 sample data into organization ${orgId}. No secrets printed.`);
} catch (error) {
  await client.query("ROLLBACK");
  console.error("Seed failed.");
  throw error;
} finally {
  client.release();
  await pool.end();
}
