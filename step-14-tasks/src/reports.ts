import { forTenant, type SqlRow, type TenantRef } from "./db";

/**
 * Step 13: durable year-end sales reports.
 *
 * The heavy reading happens in bounded pages (a Workflow step each), and each
 * page writes replace-by-page rollups so a retried step cannot double count.
 * The final aggregate only sums rollups, so it is cheap and idempotent too.
 */

export const REPORT_PAGE_SIZE = 500;
/** Hard cap on Workflow steps: one step per page, plus the fixed steps around them. */
export const REPORT_MAX_PAGES = 40;
export const REPORT_APPROVAL_EVENT = "report-approval";
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const REPORT_MIN_YEAR = 2000;
export const REPORT_MAX_YEAR = 2100;

export const REPORT_STATUSES = ["running", "awaiting_approval", "published", "refused", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export type ReportDimension = "total" | "month" | "product" | "customer";

/** What the Workflow instance is started with. Carries the step 7 tenant envelope. */
export type ReportWorkflowParams = {
  reportId: string;
  orgId: string;
  userId: string;
  requestId: string;
  year: number;
  /** Inclusive last year of the report range. Omitted means a single year. */
  endYear?: number;
  tier: "shared" | "dedicated";
  databaseBinding: string | null;
};

export type OrderPageRow = {
  order_id: string;
  order_number: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  product_id: string;
  product_name: string;
  quantity: number;
  unit_price: number;
};

export type PageRollup = {
  dimension: ReportDimension;
  dimKey: string;
  dimLabel: string;
  revenue: number;
  orders: number;
  units: number;
};

export type RollupRow = PageRollup & { page_index: number };

export type MonthTotal = { month: string; revenue: number; orders: number };
export type ProductTotal = { productId: string; productName: string; revenue: number; units: number };
export type CustomerTotal = { customerId: string; customerName: string; revenue: number; orders: number };

export type ReportTotals = {
  year: number;
  /** Inclusive last year of the range; absent on single-year totals from older runs. */
  endYear?: number;
  revenue: number;
  orders: number;
  units: number;
  months: MonthTotal[];
  topProducts: ProductTotal[];
  topCustomers: CustomerTotal[];
  pages: number;
  truncated: boolean;
  generatedAt: string;
};

export type ReportRecord = {
  reportId: string;
  orgId: string;
  userId: string;
  year: number;
  /** Inclusive last year of the requested range. Equals year for a single-year report. */
  endYear: number;
  status: ReportStatus;
  currentStep: string;
  error: string;
  totals: ReportTotals | null;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ReportRunResult = {
  reportId: string;
  status: ReportStatus;
  pages: number;
  totals: ReportTotals | null;
  note: string;
};

export type MembershipRow = { role: "admin" | "member" };

export type ReportTenant = TenantRef & { userId: string };

/** Where a run's tenant came from: the Workflow payload, never a tool argument. */
export function tenantRefFromParams(params: ReportWorkflowParams): ReportTenant {
  return {
    orgId: params.orgId,
    userId: params.userId,
    tier: params.tier === "dedicated" ? "dedicated" : "shared",
    databaseBinding: params.databaseBinding ?? null,
  };
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Page count is bounded so one report can never exhaust the Workflow step limit. */
export function planPages(orderCount: number): { pages: number; truncated: boolean } {
  if (!Number.isFinite(orderCount) || orderCount <= 0) return { pages: 0, truncated: false };
  const needed = Math.ceil(orderCount / REPORT_PAGE_SIZE);
  return { pages: Math.min(needed, REPORT_MAX_PAGES), truncated: needed > REPORT_MAX_PAGES };
}

/**
 * Aggregate one page of joined order rows into rollups.
 * Pure and deterministic: the same page always produces the same rows, which is
 * what makes "replace this page's rollups" safe to retry.
 */
export function computePageRollups(rows: OrderPageRow[]): PageRollup[] {
  const months = new Map<string, { revenue: number; orders: Set<string> }>();
  const products = new Map<string, { label: string; revenue: number; units: number }>();
  const customers = new Map<string, { label: string; revenue: number; orders: Set<string> }>();
  const allOrders = new Set<string>();
  let revenue = 0;
  let units = 0;

  for (const row of rows) {
    const lineRevenue = asNumber(row.quantity) * asNumber(row.unit_price);
    revenue += lineRevenue;
    units += asNumber(row.quantity);
    allOrders.add(String(row.order_id));

    const month = String(row.order_date).slice(0, 7);
    const m = months.get(month) ?? { revenue: 0, orders: new Set<string>() };
    m.revenue += lineRevenue;
    m.orders.add(String(row.order_id));
    months.set(month, m);

    const p = products.get(String(row.product_id)) ?? { label: String(row.product_name ?? ""), revenue: 0, units: 0 };
    p.revenue += lineRevenue;
    p.units += asNumber(row.quantity);
    products.set(String(row.product_id), p);

    const c = customers.get(String(row.customer_id)) ?? { label: String(row.customer_name ?? ""), revenue: 0, orders: new Set<string>() };
    c.revenue += lineRevenue;
    c.orders.add(String(row.order_id));
    customers.set(String(row.customer_id), c);
  }

  const out: PageRollup[] = [{
    dimension: "total",
    dimKey: "*",
    dimLabel: "",
    revenue: money(revenue),
    orders: allOrders.size,
    units,
  }];
  for (const [key, value] of months) {
    out.push({ dimension: "month", dimKey: key, dimLabel: key, revenue: money(value.revenue), orders: value.orders.size, units: 0 });
  }
  for (const [key, value] of products) {
    out.push({ dimension: "product", dimKey: key, dimLabel: value.label, revenue: money(value.revenue), orders: 0, units: value.units });
  }
  for (const [key, value] of customers) {
    out.push({ dimension: "customer", dimKey: key, dimLabel: value.label, revenue: money(value.revenue), orders: value.orders.size, units: 0 });
  }
  return out;
}

/** Merge every page's rollups into the final report totals. Pure and idempotent. */
export function summarizeRollups(rows: RollupRow[], meta: { year: number; endYear?: number; pages: number; truncated: boolean; generatedAt: string }): ReportTotals {
  let revenue = 0;
  let orders = 0;
  let units = 0;
  const months = new Map<string, { revenue: number; orders: number }>();
  const products = new Map<string, { label: string; revenue: number; units: number }>();
  const customers = new Map<string, { label: string; revenue: number; orders: number }>();

  for (const row of rows) {
    const r = asNumber(row.revenue);
    const o = asNumber(row.orders);
    const u = asNumber(row.units);
    if (row.dimension === "total") {
      revenue += r;
      orders += o;
      units += u;
    } else if (row.dimension === "month") {
      const m = months.get(row.dimKey) ?? { revenue: 0, orders: 0 };
      m.revenue += r;
      m.orders += o;
      months.set(row.dimKey, m);
    } else if (row.dimension === "product") {
      const p = products.get(row.dimKey) ?? { label: row.dimLabel, revenue: 0, units: 0 };
      p.revenue += r;
      p.units += u;
      products.set(row.dimKey, p);
    } else if (row.dimension === "customer") {
      const c = customers.get(row.dimKey) ?? { label: row.dimLabel, revenue: 0, orders: 0 };
      c.revenue += r;
      c.orders += o;
      customers.set(row.dimKey, c);
    }
  }

  return {
    year: meta.year,
    ...(meta.endYear !== undefined && meta.endYear !== meta.year ? { endYear: meta.endYear } : {}),
    revenue: money(revenue),
    orders,
    units,
    months: [...months.entries()]
      .map(([month, value]) => ({ month, revenue: money(value.revenue), orders: value.orders }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    topProducts: [...products.entries()]
      .map(([productId, value]) => ({ productId, productName: value.label, revenue: money(value.revenue), units: value.units }))
      .sort((a, b) => b.revenue - a.revenue || b.units - a.units)
      .slice(0, 10),
    topCustomers: [...customers.entries()]
      .map(([customerId, value]) => ({ customerId, customerName: value.label, revenue: money(value.revenue), orders: value.orders }))
      .sort((a, b) => b.revenue - a.revenue || b.orders - a.orders)
      .slice(0, 10),
    pages: meta.pages,
    truncated: meta.truncated,
    generatedAt: meta.generatedAt,
  };
}

function isYear(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= REPORT_MIN_YEAR && value <= REPORT_MAX_YEAR;
}

/** A human-readable label for a requested range: "2026" or "2026-2027". */
export function reportRangeLabel(year: number, endYear: number = year): string {
  return endYear > year ? `${year}-${endYear}` : String(year);
}

/**
 * Validate a requested range without touching the database or a Workflow.
 * Returns an error message, or null when the range is valid.
 */
export function reportRangeError(year: number, endYear: number): string | null {
  if (!isYear(year)) return `year must be an integer between ${REPORT_MIN_YEAR} and ${REPORT_MAX_YEAR}.`;
  if (!isYear(endYear)) return `end_year must be an integer between ${REPORT_MIN_YEAR} and ${REPORT_MAX_YEAR}.`;
  if (endYear < year) return "end_year must be greater than or equal to year.";
  return null;
}

export type ReportStartPlan =
  | { kind: "invalid"; message: string }
  | { kind: "reuse"; report: ReportRecord }
  | { kind: "start"; year: number; endYear: number; confirmationRequired: boolean };

/**
 * Decide what start_sales_report does, as a pure function: reject an invalid
 * range, reuse an active report with the same exact range, or start a new one.
 * The range (year + endYear) is part of the reuse match, so a single-year
 * report is never reused for a multi-year request.
 */
export function planReportStart(input: { year: number; endYear: number; latest: ReportRecord | null; force: boolean }): ReportStartPlan {
  const error = reportRangeError(input.year, input.endYear);
  if (error) return { kind: "invalid", message: error };
  const latest = input.latest;
  const active = latest && (latest.status === "running" || latest.status === "awaiting_approval");
  if (!input.force && active && latest.year === input.year && latest.endYear === input.endYear) {
    return { kind: "reuse", report: latest };
  }
  return { kind: "start", year: input.year, endYear: input.endYear, confirmationRequired: input.endYear > input.year };
}

/** Default report year: the previous calendar year (a year-end report). */
export function defaultReportYear(now = new Date()): number {
  return now.getUTCFullYear() - 1;
}

export function assertWorkflowParams(params: unknown): ReportWorkflowParams {
  if (!params || typeof params !== "object") throw new Error("Invalid report workflow params.");
  const p = params as Record<string, unknown>;
  const text = (key: string) => {
    const value = p[key];
    if (typeof value !== "string" || !value) throw new Error(`Invalid report workflow params: missing ${key}.`);
    return value;
  };
  const year = p.year;
  if (!isYear(year)) throw new Error("Invalid report workflow params: year must be 2000-2100.");
  const rawEnd = p.endYear;
  const endYear = rawEnd === undefined || rawEnd === null ? year : rawEnd;
  if (!isYear(endYear) || endYear < year) throw new Error("Invalid report workflow params: endYear must be between year and 2100.");
  if (p.tier !== "shared" && p.tier !== "dedicated") throw new Error("Invalid report workflow params: tier.");
  const binding = p.databaseBinding;
  const base: ReportWorkflowParams = {
    reportId: text("reportId"),
    orgId: text("orgId"),
    userId: text("userId"),
    requestId: text("requestId"),
    year,
    tier: p.tier,
    databaseBinding: typeof binding === "string" && binding ? binding : null,
  };
  // Only carry endYear when the caller asked for a range, so single-year params round-trip unchanged.
  return rawEnd === undefined || rawEnd === null ? base : { ...base, endYear };
}

// ---------------------------------------------------------------------------
// SQL (all tenant-scoped through forTenant, so RLS applies to every statement)
// ---------------------------------------------------------------------------

function mapReport(row: SqlRow): ReportRecord {
  const year = Number(row.year);
  return {
    reportId: String(row.report_id),
    orgId: String(row.org_id),
    userId: String(row.user_id),
    year,
    // Older rows (before the range migration) fall back to a single year.
    endYear: row.end_year === null || row.end_year === undefined ? year : Number(row.end_year),
    status: String(row.status) as ReportStatus,
    currentStep: String(row.current_step ?? ""),
    error: String(row.error ?? ""),
    totals: (row.totals_json ?? null) as ReportTotals | null,
    approvedBy: (row.approved_by ?? null) as string | null,
    approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
    publishedAt: row.published_at ? new Date(row.published_at as string).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

export async function createReport(tenant: ReportTenant, input: { reportId: string; year: number; endYear?: number; requestId: string }): Promise<ReportRecord> {
  // The user id always comes with the tenant ref built from the Workflow payload.
  if (!tenant.userId) throw new Error("Missing report owner.");
  const endYear = input.endYear ?? input.year;
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `INSERT INTO sales_reports (org_id, report_id, user_id, year, end_year, status, current_step, request_id)
     VALUES ($1, $2, $3, $4, $5, 'running', 'queued', $6)
     ON CONFLICT (org_id, report_id) DO UPDATE
       SET updated_at = now()
     RETURNING *`,
    [tenant.orgId, input.reportId, tenant.userId, input.year, endYear, input.requestId],
  ));
  return mapReport(rows[0]);
}

export async function setReportProgress(tenant: TenantRef, reportId: string, stepName: string): Promise<void> {
  await forTenant(tenant, (sql) => sql(
    `UPDATE sales_reports SET current_step = $3, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [tenant.orgId, reportId, stepName.slice(0, 120)],
  ));
}

export async function countReportOrders(tenant: TenantRef, year: number, endYear: number = year): Promise<number> {
  const rows = await forTenant(tenant, (sql) => sql<{ n: number }>(
    `SELECT COUNT(DISTINCT o.order_id)::int AS n
     FROM orders o
     WHERE o.org_id = $1
       AND o.order_date >= make_date($2, 1, 1)
       AND o.order_date < make_date($3 + 1, 1, 1)`,
    [tenant.orgId, year, endYear],
  ));
  return asNumber(rows[0]?.n);
}

export async function loadOrderPage(tenant: TenantRef, year: number, offset: number, limit: number, endYear: number = year): Promise<OrderPageRow[]> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `SELECT o.order_id, o.order_number, o.order_date::text AS order_date,
            o.customer_id, COALESCE(c.customer_name, '') AS customer_name,
            oi.product_id, COALESCE(p.product_name, '') AS product_name,
            oi.quantity, oi.unit_price
     FROM orders o
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     LEFT JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE o.org_id = $1
       AND o.order_date >= make_date($2, 1, 1)
       AND o.order_date < make_date($5 + 1, 1, 1)
     ORDER BY o.order_id, oi.order_item_id
     LIMIT $3 OFFSET $4`,
    [tenant.orgId, year, limit, offset, endYear],
  ));
  return rows.map((row) => ({
    order_id: String(row.order_id),
    order_number: String(row.order_number),
    order_date: String(row.order_date),
    customer_id: String(row.customer_id),
    customer_name: String(row.customer_name ?? ""),
    product_id: String(row.product_id),
    product_name: String(row.product_name ?? ""),
    quantity: asNumber(row.quantity),
    unit_price: asNumber(row.unit_price),
  }));
}

/**
 * Replace one page's rollups. DELETE + INSERT in one tenant transaction makes a
 * retried page step produce exactly the same rows it produced the first time.
 */
export async function replacePageRollups(tenant: TenantRef, reportId: string, pageIndex: number, rollups: PageRollup[]): Promise<number> {
  return forTenant(tenant, async (sql) => {
    await sql(
      `DELETE FROM sales_report_rollups WHERE org_id = $1 AND report_id = $2 AND page_index = $3`,
      [tenant.orgId, reportId, pageIndex],
    );
    for (const rollup of rollups) {
      await sql(
        `INSERT INTO sales_report_rollups (org_id, report_id, page_index, dimension, dim_key, dim_label, revenue, orders, units)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (org_id, report_id, page_index, dimension, dim_key) DO UPDATE
           SET dim_label = EXCLUDED.dim_label, revenue = EXCLUDED.revenue,
               orders = EXCLUDED.orders, units = EXCLUDED.units, updated_at = now()`,
        [tenant.orgId, reportId, pageIndex, rollup.dimension, rollup.dimKey, rollup.dimLabel, rollup.revenue, rollup.orders, rollup.units],
      );
    }
    return rollups.length;
  });
}

export async function loadRollups(tenant: TenantRef, reportId: string): Promise<RollupRow[]> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `SELECT page_index, dimension, dim_key, dim_label, revenue, orders, units
     FROM sales_report_rollups WHERE org_id = $1 AND report_id = $2
     ORDER BY page_index, dimension, dim_key`,
    [tenant.orgId, reportId],
  ));
  return rows.map((row) => ({
    page_index: Number(row.page_index),
    dimension: String(row.dimension) as ReportDimension,
    // The pg driver returns the column names, so map from snake_case here.
    dimKey: String(row.dim_key),
    dimLabel: String(row.dim_label ?? ""),
    revenue: asNumber(row.revenue),
    orders: asNumber(row.orders),
    units: asNumber(row.units),
  }));
}

export async function markReportAwaitingApproval(tenant: TenantRef, reportId: string, totals: ReportTotals): Promise<void> {
  await forTenant(tenant, (sql) => sql(
    `UPDATE sales_reports
     SET status = 'awaiting_approval', current_step = 'awaiting_approval',
         totals_json = $3::jsonb, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [tenant.orgId, reportId, JSON.stringify(totals)],
  ));
}

export async function publishReport(tenant: TenantRef, reportId: string, approverUserId: string): Promise<ReportRecord | null> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `UPDATE sales_reports
     SET status = 'published', current_step = 'published',
         approved_by = $3, approved_at = COALESCE(approved_at, now()),
         published_at = COALESCE(published_at, now()), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'
     RETURNING *`,
    [tenant.orgId, reportId, approverUserId],
  ));
  if (rows[0]) return mapReport(rows[0]);
  // Already published: return it so a repeated approval is a no-op, not an error.
  return getReport(tenant, reportId);
}

export async function refuseReport(tenant: TenantRef, reportId: string, reason: string): Promise<ReportRecord | null> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `UPDATE sales_reports
     SET status = 'refused', current_step = 'refused', error = $3, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')
     RETURNING *`,
    [tenant.orgId, reportId, reason.slice(0, 1000)],
  ));
  return rows[0] ? mapReport(rows[0]) : getReport(tenant, reportId);
}

export async function failReport(tenant: TenantRef, reportId: string, reason: string): Promise<void> {
  await forTenant(tenant, (sql) => sql(
    `UPDATE sales_reports
     SET status = 'failed', current_step = 'failed', error = $3, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [tenant.orgId, reportId, reason.slice(0, 1000)],
  ));
}

export async function getReport(tenant: TenantRef, reportId: string): Promise<ReportRecord | null> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `SELECT * FROM sales_reports WHERE org_id = $1 AND report_id = $2 LIMIT 1`,
    [tenant.orgId, reportId],
  ));
  return rows[0] ? mapReport(rows[0]) : null;
}

export async function getLatestReport(tenant: TenantRef): Promise<ReportRecord | null> {
  const rows = await forTenant(tenant, (sql) => sql<SqlRow>(
    `SELECT * FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [tenant.orgId],
  ));
  return rows[0] ? mapReport(rows[0]) : null;
}

export async function getMemberRole(orgId: string, userId: string): Promise<MembershipRow | null> {
  const { env } = await import("cloudflare:workers");
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  return { role: row.role === "owner" || row.role === "admin" ? "admin" : "member" };
}
