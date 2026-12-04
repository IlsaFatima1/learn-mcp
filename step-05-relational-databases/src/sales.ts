import { query } from "./db";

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
  monthly_revenue: `
    SELECT date_trunc('month', order_date)::date AS month,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue,
           COUNT(DISTINCT order_id)::int AS orders
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY 1
    ORDER BY 1
  `,
  top_products: `
    SELECT product_name,
           SUM(quantity)::int AS units_sold,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY product_name
    ORDER BY revenue DESC, units_sold DESC, product_name
    LIMIT 10
  `,
  best_customers: `
    SELECT customer_name,
           customer_email,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue,
           COUNT(DISTINCT order_id)::int AS orders
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_name, customer_email
    ORDER BY revenue DESC, orders DESC, customer_name
    LIMIT 10
  `,
  category_revenue: `
    SELECT category_name,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue,
           SUM(quantity)::int AS units_sold
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY category_name
    ORDER BY revenue DESC, category_name
  `,
  average_order_value: `
    SELECT COALESCE(SUM(quantity * unit_price)::numeric(12,2), 0) AS total_revenue,
           COUNT(DISTINCT order_id)::int AS orders,
           CASE WHEN COUNT(DISTINCT order_id) = 0 THEN 0::numeric(12,2)
                ELSE (SUM(quantity * unit_price) / COUNT(DISTINCT order_id))::numeric(12,2)
           END AS average_order_value
    FROM staging.flat_sales
    WHERE org_id = $1
  `,
  orders_by_city: `
    SELECT customer_city AS city,
           COUNT(DISTINCT order_id)::int AS orders,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_city
    ORDER BY orders DESC, revenue DESC, city
  `,
  product_sales_trend: `
    SELECT date_trunc('month', order_date)::date AS month,
           product_name,
           SUM(quantity)::int AS units_sold,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY 1, product_name
    ORDER BY 1, revenue DESC, product_name
  `,
  recent_orders: `
    SELECT order_number,
           order_date,
           order_status,
           customer_name,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY order_id, order_number, order_date, order_status, customer_name
    ORDER BY order_date DESC, order_number DESC
    LIMIT 10
  `,
  repeat_customers: `
    SELECT customer_name,
           customer_email,
           COUNT(DISTINCT order_id)::int AS orders,
           SUM(quantity * unit_price)::numeric(12,2) AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_name, customer_email
    HAVING COUNT(DISTINCT order_id) > 1
    ORDER BY orders DESC, revenue DESC, customer_name
    LIMIT 10
  `,
  customer_lifetime_value: `
    SELECT customer_name,
           customer_email,
           SUM(quantity * unit_price)::numeric(12,2) AS customer_lifetime_value,
           COUNT(DISTINCT order_id)::int AS orders
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_name, customer_email
    ORDER BY customer_lifetime_value DESC, customer_name
    LIMIT 10
  `,
};

export async function answerBusinessQuestion(question: BusinessQuestion, orgId: string): Promise<SqlRowLike[]> {
  return query(NORMALIZED_SQL[question], [orgId]);
}

export async function compareDesigns(question: ComparableQuestion, orgId: string): Promise<{
  question: ComparableQuestion;
  orgId: string;
  flat: SqlRowLike[];
  normalized: SqlRowLike[];
  differences: string[];
  anomalies: string[];
}> {
  const [flat, normalized] = await Promise.all([
    query(FLAT_SQL[question], [orgId]),
    query(NORMALIZED_SQL[question], [orgId]),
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

  return { question, orgId, flat, normalized, differences, anomalies };
}

export type SqlRowLike = Record<string, unknown>;

export async function describeSchema(): Promise<{
  tables: Array<{ tableSchema: string; tableName: string; columns: Array<Record<string, unknown>> }>;
  keys: Array<Record<string, unknown>>;
}> {
  const columns = await query<{ table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string; ordinal_position: number }>(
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

  const keys = await query<Record<string, unknown>>(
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
    if (!tableMap.has(key)) {
      tableMap.set(key, { tableSchema: column.table_schema, tableName: column.table_name, columns: [] });
    }
    tableMap.get(key)?.columns.push({ ...column });
  }

  return { tables: [...tableMap.values()], keys };
}
