import { env } from "cloudflare:workers";
import { forTenant, queryDirect, tenantQuery, type SqlRow, type TenantRef } from "./db";
import {
  buildOrderCreatedEvent,
  buildThresholdEvent,
  hasCrossedThreshold,
  insertOutboxEventTx,
  monthOf,
  publishEvent,
} from "./events";

export const BUSINESS_QUESTIONS = [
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
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];
export type ComparableQuestion = BusinessQuestion;
export type SqlRowLike = Record<string, unknown>;

function refOf(tenant: string | TenantRef): TenantRef {
  return typeof tenant === "string" ? { orgId: tenant, tier: "shared", databaseBinding: null } : tenant;
}

const NORMALIZED_SQL: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT date_trunc('month', o.order_date)::date AS month,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
    GROUP BY 1
    ORDER BY 1
  `,
  top_products: `
    SELECT p.product_name,
           SUM(oi.quantity)::int AS units_sold,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
    FROM order_items oi
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1
    GROUP BY p.org_id, p.product_id, p.product_name
    ORDER BY revenue DESC, units_sold DESC, p.product_name
    LIMIT 10
  `,
  best_customers: `
    SELECT c.customer_name,
           c.customer_email,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.org_id, c.customer_id, c.customer_name, c.customer_email
    ORDER BY revenue DESC, orders DESC, c.customer_name
    LIMIT 10
  `,
  category_revenue: `
    SELECT cat.category_name,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue,
           SUM(oi.quantity)::int AS units_sold
    FROM order_items oi
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
    WHERE oi.org_id = $1
    GROUP BY cat.org_id, cat.category_id, cat.category_name
    ORDER BY revenue DESC, cat.category_name
  `,
  average_order_value: `
    SELECT COALESCE(SUM(oi.quantity * oi.unit_price)::numeric(12,2), 0) AS total_revenue,
           COUNT(DISTINCT o.order_id)::int AS orders,
           CASE WHEN COUNT(DISTINCT o.order_id) = 0 THEN 0::numeric(12,2)
                ELSE (SUM(oi.quantity * oi.unit_price) / COUNT(DISTINCT o.order_id))::numeric(12,2)
           END AS average_order_value
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
  `,
  orders_by_city: `
    SELECT c.customer_city AS city,
           COUNT(DISTINCT o.order_id)::int AS orders,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.customer_city
    ORDER BY orders DESC, revenue DESC, city
  `,
  product_sales_trend: `
    SELECT date_trunc('month', o.order_date)::date AS month,
           p.product_name,
           SUM(oi.quantity)::int AS units_sold,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
    FROM order_items oi
    JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1
    GROUP BY 1, p.org_id, p.product_id, p.product_name
    ORDER BY 1, revenue DESC, p.product_name
  `,
  recent_orders: `
    SELECT o.order_number,
           o.order_date,
           o.order_status,
           c.customer_name,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY o.org_id, o.order_id, o.order_number, o.order_date, o.order_status, c.customer_name
    ORDER BY o.order_date DESC, o.order_number DESC
    LIMIT 10
  `,
  repeat_customers: `
    SELECT c.customer_name,
           c.customer_email,
           COUNT(DISTINCT o.order_id)::int AS orders,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.org_id, c.customer_id, c.customer_name, c.customer_email
    HAVING COUNT(DISTINCT o.order_id) > 1
    ORDER BY orders DESC, revenue DESC, c.customer_name
    LIMIT 10
  `,
  customer_lifetime_value: `
    SELECT c.customer_name,
           c.customer_email,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS customer_lifetime_value,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.org_id, c.customer_id, c.customer_name, c.customer_email
    ORDER BY customer_lifetime_value DESC, c.customer_name
    LIMIT 10
  `,
};

const FLAT_SQL: Record<ComparableQuestion, string> = {
  monthly_revenue: `SELECT date_trunc('month', order_date)::date AS month, SUM(quantity * unit_price)::numeric(12,2) AS revenue, COUNT(DISTINCT order_id)::int AS orders FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1 ORDER BY 1`,
  top_products: `SELECT product_name, SUM(quantity)::int AS units_sold, SUM(quantity * unit_price)::numeric(12,2) AS revenue FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY revenue DESC, units_sold DESC, product_name LIMIT 10`,
  best_customers: `SELECT customer_name, customer_email, SUM(quantity * unit_price)::numeric(12,2) AS revenue, COUNT(DISTINCT order_id)::int AS orders FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name, customer_email ORDER BY revenue DESC, orders DESC, customer_name LIMIT 10`,
  category_revenue: `SELECT category_name, SUM(quantity * unit_price)::numeric(12,2) AS revenue, SUM(quantity)::int AS units_sold FROM staging.flat_sales WHERE org_id = $1 GROUP BY category_name ORDER BY revenue DESC, category_name`,
  average_order_value: `SELECT COALESCE(SUM(quantity * unit_price)::numeric(12,2), 0) AS total_revenue, COUNT(DISTINCT order_id)::int AS orders, CASE WHEN COUNT(DISTINCT order_id) = 0 THEN 0::numeric(12,2) ELSE (SUM(quantity * unit_price) / COUNT(DISTINCT order_id))::numeric(12,2) END AS average_order_value FROM staging.flat_sales WHERE org_id = $1`,
  orders_by_city: `SELECT customer_city AS city, COUNT(DISTINCT order_id)::int AS orders, SUM(quantity * unit_price)::numeric(12,2) AS revenue FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_city ORDER BY orders DESC, revenue DESC, city`,
  product_sales_trend: `SELECT date_trunc('month', order_date)::date AS month, product_name, SUM(quantity)::int AS units_sold, SUM(quantity * unit_price)::numeric(12,2) AS revenue FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1, product_name ORDER BY 1, revenue DESC, product_name`,
  recent_orders: `SELECT order_number, order_date, order_status, customer_name, SUM(quantity * unit_price)::numeric(12,2) AS revenue FROM staging.flat_sales WHERE org_id = $1 GROUP BY order_id, order_number, order_date, order_status, customer_name ORDER BY order_date DESC, order_number DESC LIMIT 10`,
  repeat_customers: `SELECT customer_name, customer_email, COUNT(DISTINCT order_id)::int AS orders, SUM(quantity * unit_price)::numeric(12,2) AS revenue FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name, customer_email HAVING COUNT(DISTINCT order_id) > 1 ORDER BY orders DESC, revenue DESC, customer_name LIMIT 10`,
  customer_lifetime_value: `SELECT customer_name, customer_email, SUM(quantity * unit_price)::numeric(12,2) AS customer_lifetime_value, COUNT(DISTINCT order_id)::int AS orders FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name, customer_email ORDER BY customer_lifetime_value DESC, customer_name LIMIT 10`,
};

export async function answerBusinessQuestion(question: BusinessQuestion, tenant: string | TenantRef): Promise<SqlRowLike[]> {
  const ref = refOf(tenant);
  return tenantQuery<SqlRowLike>(ref, NORMALIZED_SQL[question], [ref.orgId]);
}

export async function compareDesigns(question: ComparableQuestion, tenant: string | TenantRef): Promise<{
  question: ComparableQuestion;
  orgId: string;
  flat: SqlRowLike[];
  normalized: SqlRowLike[];
  differences: string[];
  anomalies: string[];
}> {
  const ref = refOf(tenant);
  const [flat, normalized] = await Promise.all([
    tenantQuery<SqlRowLike>(ref, FLAT_SQL[question], [ref.orgId]),
    tenantQuery<SqlRowLike>(ref, NORMALIZED_SQL[question], [ref.orgId]),
  ]);

  const differences: string[] = [];
  if (flat.length !== normalized.length) {
    differences.push(`Row count differs: flat=${flat.length}, normalized=${normalized.length}.`);
  }
  if (JSON.stringify(flat) !== JSON.stringify(normalized)) {
    differences.push("Flat rows repeat facts and can produce different grouping; normalized tables keep each fact once.");
  }
  const anomalies = [
    "Flat design repeats customer facts, so one customer can appear with different names, emails or cities.",
    "Flat design repeats product facts, so one product can appear with different names, categories or prices.",
    "Flat design can put multiple products in one cell, so a spreadsheet cell is not one atomic value.",
    "Order-level fields repeated on every line can disagree; normalized orders keep order facts once.",
    "order_items.unit_price is a deliberate historical snapshot, not a duplicate of products.product_price.",
  ];
  return { question, orgId: ref.orgId, flat, normalized, differences, anomalies };
}

export async function describeSchema(): Promise<{
  tables: Array<{ tableSchema: string; tableName: string; columns: Array<Record<string, unknown>> }>;
  keys: Array<Record<string, unknown>>;
}> {
  // Schema metadata is not tenant-scoped business data.
  const columns = await queryDirect<{
    table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string; ordinal_position: number;
  }>(
    `
      SELECT table_schema, table_name, column_name, data_type, is_nullable, ordinal_position
      FROM information_schema.columns
      WHERE table_schema IN ('public', 'staging')
        AND table_name IN (
          'flat_sales','flat_sales_1nf','orders_2nf','order_items_2nf',
          'customers','categories','products','orders','order_items'
        )
      ORDER BY table_schema, table_name, ordinal_position
    `,
  );
  const keys = await queryDirect<Record<string, unknown>>(
    `
      SELECT n.nspname AS table_schema,
             cl.relname AS table_name,
             c.conname AS constraint_name,
             c.contype AS constraint_type,
             pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname IN ('public', 'staging')
        AND cl.relname IN (
          'flat_sales','flat_sales_1nf','orders_2nf','order_items_2nf',
          'customers','categories','products','orders','order_items'
        )
        AND c.contype IN ('p','f')
      ORDER BY n.nspname, cl.relname, c.conname
    `,
  );
  const tableMap = new Map<string, { tableSchema: string; tableName: string; columns: Array<Record<string, unknown>> }>();
  for (const column of columns) {
    const key = `${column.table_schema}.${column.table_name}`;
    if (!tableMap.has(key)) tableMap.set(key, { tableSchema: column.table_schema, tableName: column.table_name, columns: [] });
    tableMap.get(key)?.columns.push({ ...column });
  }
  return { tables: [...tableMap.values()], keys };
}

export type ListOrdersInput = {
  limit?: number;
  cursor?: string;
  dateFrom?: string;
  dateTo?: string;
  customerId?: string;
  productId?: string;
};

function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ d: orderDate, id: orderId })).replace(/=+$/g, "");
}

function decodeCursor(cursor: string): { d: string; id: string } {
  const pad = cursor.length % 4 === 0 ? "" : "=".repeat(4 - (cursor.length % 4));
  const obj = JSON.parse(atob(cursor + pad)) as { d?: unknown; id?: unknown };
  if (typeof obj.d !== "string" || typeof obj.id !== "string") throw new Error("Invalid cursor.");
  if (!/^\d{4}-\d{2}-\d{2}/.test(obj.d) || obj.id.length < 1) throw new Error("Invalid cursor.");
  return { d: obj.d, id: obj.id };
}

export async function listOrders(tenant: string | TenantRef, input: ListOrdersInput): Promise<{
  orders: SqlRowLike[];
  nextCursor: string | null;
  limit: number;
}> {
  const ref = refOf(tenant);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const params: unknown[] = [ref.orgId];
  const where: string[] = ["o.org_id = $1"];
  let p = 2;
  if (input.dateFrom) { where.push(`o.order_date >= $${p++}::date`); params.push(input.dateFrom); }
  if (input.dateTo) { where.push(`o.order_date <= $${p++}::date`); params.push(input.dateTo); }
  if (input.customerId) { where.push(`o.customer_id = $${p++}`); params.push(input.customerId); }
  if (input.productId) {
    where.push(`EXISTS (SELECT 1 FROM order_items oi2 WHERE oi2.org_id = o.org_id AND oi2.order_id = o.order_id AND oi2.product_id = $${p++})`);
    params.push(input.productId);
  }
  if (input.cursor) {
    const c = decodeCursor(input.cursor);
    where.push(`(o.order_date, o.order_id) < ($${p++}::date, $${p++})`);
    params.push(c.d, c.id);
  }
  params.push(limit + 1);
  const sql = `
    SELECT o.order_id, o.order_number, o.order_date, o.order_status,
           c.customer_id, c.customer_name,
           SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS total,
           COUNT(oi.order_item_id)::int AS item_count
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE ${where.join(" AND ")}
    GROUP BY o.org_id, o.order_id, o.order_number, o.order_date, o.order_status, c.customer_id, c.customer_name
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $${p}
  `;
  const rows = await tenantQuery<SqlRowLike>(ref, sql, params);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1] as { order_date?: string; order_id?: string } | undefined;
  const nextCursor = hasMore && last?.order_date && last?.order_id
    ? encodeCursor(String(last.order_date).slice(0, 10), String(last.order_id))
    : null;
  return { orders: page, nextCursor, limit };
}

export type ListCustomersInput = {
  search?: string;
  limit?: number;
  cursor?: string;
};

/**
 * Read-only customer directory for the signed-in company: customer id, name,
 * email and city. Used by list_orders filters and by bulk_import_orders rows.
 * Runs inside a tenant transaction (app.tenant_id set for this company) and pins
 * org_id = $1, so RLS and the tenant filter both hold; no org id is accepted.
 */
export async function listCustomers(
  tenant: string | TenantRef,
  input: ListCustomersInput,
): Promise<{ orgId: string; customers: SqlRowLike[]; nextCursor: string | null; limit: number }> {
  const ref = refOf(tenant);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const params: unknown[] = [ref.orgId];
  const where: string[] = ["org_id = $1"];
  let p = 2;
  const search = (input.search ?? "").trim().slice(0, 200);
  if (search) {
    where.push(`(customer_name ILIKE $${p} OR customer_email ILIKE $${p} OR customer_city ILIKE $${p})`);
    params.push(`%${search}%`);
    p += 1;
  }
  const cursor = (input.cursor ?? "").trim().slice(0, 128);
  if (cursor) {
    where.push(`customer_id > $${p}`);
    params.push(cursor);
    p += 1;
  }
  params.push(limit + 1);
  const rows = await tenantQuery<SqlRowLike>(
    ref,
    `
      SELECT customer_id, customer_name, customer_email, customer_city
      FROM customers
      WHERE ${where.join(" AND ")}
      ORDER BY customer_id
      LIMIT $${p}
    `,
    params,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.length > 0 ? (page[page.length - 1] as { customer_id?: unknown } | undefined) : undefined;
  const nextCursor = hasMore && last && typeof last.customer_id === "string" ? last.customer_id : null;
  return { orgId: ref.orgId, customers: page, nextCursor, limit };
}

export type SummaryBy = "month" | "product" | "customer";

export async function getSalesSummary(tenant: string | TenantRef, by: SummaryBy): Promise<{ by: SummaryBy; rows: SqlRowLike[] }> {
  const ref = refOf(tenant);
  const sqlBy: Record<SummaryBy, string> = {
    month: `
      SELECT date_trunc('month', o.order_date)::date AS month,
             COUNT(DISTINCT o.order_id)::int AS orders,
             SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
      LIMIT 24
    `,
    product: `
      SELECT p.product_id, p.product_name,
             SUM(oi.quantity)::int AS units_sold,
             SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.org_id, p.product_id, p.product_name
      ORDER BY revenue DESC, p.product_name
      LIMIT 20
    `,
    customer: `
      SELECT c.customer_id, c.customer_name,
             COUNT(DISTINCT o.order_id)::int AS orders,
             SUM(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.org_id, c.customer_id, c.customer_name
      ORDER BY revenue DESC, c.customer_name
      LIMIT 20
    `,
  };
  const rows = await tenantQuery<SqlRowLike>(ref, sqlBy[by], [ref.orgId]);
  return { by, rows };
}

export type CreateOrderItemInput = { product_id: string; quantity: number };
export type CreateOrderInput = {
  order_number: string;
  customer_id: string;
  order_date?: string;
  order_status?: string;
  items: CreateOrderItemInput[];
  /** Optional stable id for idempotent submission (Step 11 draft submit). */
  order_id?: string;
};

export async function createOrder(tenant: string | TenantRef, input: CreateOrderInput): Promise<SqlRowLike> {
  const ref = refOf(tenant);
  if (!input.items.length) throw new Error("Order must have at least one item.");
  if (input.items.length > 20) throw new Error("Order cannot have more than 20 items.");

  // Events created by this transaction are published AFTER commit, so a slow
  // client or a Queue hiccup never blocks or fails the order itself.
  const pendingEventIds: string[] = [];
  const order = await forTenant(ref, async (sql) => {
    const orderId = input.order_id?.trim() || `ord-${crypto.randomUUID().slice(0, 8)}`;

    // Idempotency: if a stable order_id was provided and already exists for this
    // tenant, return the existing order (prevents duplicate orders on retry after
    // a lost response). The row is tenant-scoped by RLS and the explicit org filter.
    if (input.order_id) {
      const existing = await sql<SqlRowLike>(
        `SELECT o.order_id, o.order_number, o.order_date, o.order_status, o.customer_id,
                COALESCE(SUM(oi.quantity * oi.unit_price),0)::numeric(12,2) AS total,
                COUNT(oi.order_item_id)::int AS item_count
         FROM orders o
         LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_id = $2
         GROUP BY o.org_id, o.order_id, o.order_number, o.order_date, o.order_status, o.customer_id`,
        [ref.orgId, orderId],
      );
      if (existing.length > 0) return existing[0];
    }

    // Validate customer exists in this tenant (RLS also protects; we return same not-found style).
    const customers = await sql<SqlRow>(
      `SELECT customer_id, customer_name FROM customers WHERE org_id = $1 AND customer_id = $2`,
      [ref.orgId, input.customer_id],
    );
    if (customers.length === 0) throw new Error("Order could not be created: invalid customer or product.");
    const customerName = String(customers[0].customer_name ?? "");

    const productIds = input.items.map((i) => i.product_id);
    const products = await sql<SqlRow>(`SELECT product_id, product_price FROM products WHERE org_id = $1 AND product_id = ANY($2::text[])`, [ref.orgId, productIds]);
    if (products.length !== new Set(productIds).size) throw new Error("Order could not be created: invalid customer or product.");
    const priceById = new Map(products.map((p) => [String(p.product_id), p.product_price]));

    const orderDate = input.order_date ?? new Date().toISOString().slice(0, 10);
    const orderStatus = input.order_status ?? "paid";

    await sql(
      `INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
       VALUES ($1,$2,$3,$4::date,$5,$6)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [ref.orgId, orderId, input.order_number, orderDate, orderStatus, input.customer_id],
    );

    // If a concurrent insert won the race, do not duplicate items.
    const already = await sql<SqlRow>(`SELECT 1 AS ok FROM order_items WHERE org_id = $1 AND order_id = $2 LIMIT 1`, [ref.orgId, orderId]);
    if (already.length === 0) {
      let itemNo = 1;
      for (const item of input.items) {
        const unitPrice = priceById.get(item.product_id);
        await sql(
          `INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (org_id, order_id, order_item_id) DO NOTHING`,
          [ref.orgId, orderId, itemNo++, item.product_id, unitPrice, item.quantity],
        );
      }
    }

    const rows = await sql<SqlRowLike>(
      `SELECT o.order_id, o.order_number, o.order_date, o.order_status, o.customer_id,
              COALESCE(SUM(oi.quantity * oi.unit_price),0)::numeric(12,2) AS total,
              COUNT(oi.order_item_id)::int AS item_count
       FROM orders o
       LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_id = $2
       GROUP BY o.org_id, o.order_id, o.order_number, o.order_date, o.order_status, o.customer_id`,
      [ref.orgId, orderId],
    );
    const order = rows[0] ?? { order_id: orderId };

    // Step 15: the business change and its events commit together. A rollback
    // removes both, so a failed order can never leave an event behind.
    const createdAt = new Date().toISOString();
    const orderEvent = buildOrderCreatedEvent({
      orderId: String(order.order_id ?? orderId),
      orderNumber: String(order.order_number ?? input.order_number),
      total: Number(order.total ?? 0),
      customerName,
      createdAt,
    });
    const insertedOrderEvent = await insertOutboxEventTx(
      sql as any,
      ref.orgId,
      orderEvent,
      (input as { actor_user_id?: string }).actor_user_id ?? "",
    );
    if (insertedOrderEvent) pendingEventIds.push(orderEvent.eventId);

    const thresholdEventId = await maybeEmitThresholdTx(sql as any, ref, orderDate, createdAt);
    if (thresholdEventId) pendingEventIds.push(thresholdEventId);

    return order;
  });

  for (const eventId of pendingEventIds) {
    await publishEvent(eventId, ref.orgId).catch(() => false);
  }
  return order;
}

/**
 * Threshold rule, inside the order transaction.
 *
 * The threshold VALUE is a company setting in D1; the crossing STATE is in Neon
 * next to the sales it measures. `sales_threshold_state` has a primary key of
 * (org_id, month), so the first crossing inserts and every later order in that
 * month conflicts: exactly one event per company per month, even on retries.
 */
async function maybeEmitThresholdTx(
  sql: <R = Record<string, unknown>>(text: string, params?: readonly unknown[]) => Promise<R[]>,
  ref: TenantRef,
  orderDate: string,
  createdAt: string,
): Promise<string | null> {
  let settings: { sales_threshold: number; currency: string } | null = null;
  try {
    settings = await env.DB.prepare("SELECT sales_threshold, currency FROM company_settings WHERE org_id = ?")
      .bind(ref.orgId)
      .first<{ sales_threshold: number; currency: string }>();
  } catch {
    // Settings are optional; without them there is no configured threshold.
    return null;
  }
  const threshold = Number(settings?.sales_threshold ?? 0);
  if (!Number.isFinite(threshold) || threshold <= 0) return null;

  const month = `${monthOf(`${orderDate}T00:00:00.000Z`)}-01`;
  const totals = await sql<{ total: string }>(
    `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(16,2) AS total
     FROM orders o
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND date_trunc('month', o.order_date) = $2::date`,
    [ref.orgId, month],
  );
  const total = Number(totals[0]?.total ?? 0);
  if (!hasCrossedThreshold(total, threshold)) return null;

  const state = await sql<{ event_id: string }>(
    `INSERT INTO sales_threshold_state (org_id, month, threshold, total, event_id)
     VALUES ($1, $2::date, $3, $4, $5)
     ON CONFLICT (org_id, month) DO NOTHING
     RETURNING event_id`,
    [ref.orgId, month, threshold, total, `evt_threshold_${ref.orgId}_${month.slice(0, 7)}`],
  );
  if (state.length === 0) return null;

  const event = buildThresholdEvent({
    orgId: ref.orgId,
    month: month.slice(0, 7),
    total,
    threshold,
    currency: settings?.currency ?? "USD",
    createdAt,
  });
  const inserted = await insertOutboxEventTx(sql, ref.orgId, event, "");
  return inserted ? event.eventId : null;
}
