import { z } from "zod";
import { env } from "cloudflare:workers";
import { forTenant, type TenantRef } from "./db";
import { createOrder } from "./sales";
import type { TenantContext, TenantTier } from "./tenant";
import { readTestConfig, shouldInject, type InjectFn, type TestConfig } from "./test-hooks";

/**
 * Step 12: background CSV order imports.
 *
 * Pure helpers (CSV parsing, validation, batching, message schema) are kept
 * separate from the database work so they can be unit tested in Node.
 * The consumer core takes a dependency object, so idempotency, refusal and
 * dead-letter behaviour can be tested without a live Neon database.
 */

export const IMPORT_QUEUE_NAME = "learn-mcp-step-13-order-imports";
export const IMPORT_DLQ_NAME = "learn-mcp-step-13-order-imports-dlq";

export const IMPORT_CSV_MAX_BYTES = 256 * 1024; // 256 KiB of CSV text
export const IMPORT_MAX_ROWS = 1000;
export const IMPORT_BATCH_SIZE = 50;
export const IMPORT_MAX_FAILURES_IN_STATUS = 10;

/**
 * The DLQ is detected by queue name in the Worker's queue handler, and an
 * isolated staging Worker runs its own queue names, so the name is
 * configuration rather than a constant: `IMPORT_DLQ_QUEUE` wins when set and
 * production (which does not set it) falls back to the Step 12 queue.
 */
export function resolveDlqName(configured?: string | null): string {
  const name = typeof configured === "string" ? configured.trim() : "";
  return name.length > 0 ? name : IMPORT_DLQ_NAME;
}

/**
 * Import ids are `imp-<uuid>` in every normal run. While the staging-only test
 * mode is on they take the configured test prefix instead, so the fault
 * injection gate (test-hooks.ts) can only fire for imports an operator created
 * during that window. Production never sets IMPORT_TEST_MODE, so its ids and
 * its injection behaviour are unchanged.
 */
export function buildImportId(
  cfg: Pick<TestConfig, "enabled" | "importPrefix"> = readTestConfig(),
): string {
  const prefix = cfg.enabled && /^[a-zA-Z0-9-]{1,32}$/.test(cfg.importPrefix) ? cfg.importPrefix : "imp-";
  return `${prefix}${crypto.randomUUID()}`;
}

export const IMPORT_STATUSES = [
  "queued",
  "processing",
  "completed",
  "completed_with_errors",
  "refused",
  "failed",
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const IMPORT_ROW_STATUSES = ["pending", "processing", "succeeded", "failed", "refused"] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

export const REQUIRED_CSV_COLUMNS = ["order_number", "customer_id", "product_id", "quantity"] as const;
export const OPTIONAL_CSV_COLUMNS = ["order_date", "order_status"] as const;
const ALLOWED_CSV_COLUMNS = new Set<string>([...REQUIRED_CSV_COLUMNS, ...OPTIONAL_CSV_COLUMNS]);
const ALLOWED_ORDER_STATUSES = new Set(["paid", "shipped", "delivered"]);

export type ParsedCsv = {
  header: string[];
  rows: string[][];
};

export type ValidImportRow = {
  rowNumber: number;
  order_number: string;
  customer_id: string;
  product_id: string;
  quantity: number;
  order_date?: string;
  order_status?: "paid" | "shipped" | "delivered";
};

export type InvalidImportRow = {
  rowNumber: number;
  reason: string;
};

export type ImportPlan = {
  header: string[];
  rows: ValidImportRow[];
  invalidRows: InvalidImportRow[];
  totalRows: number;
};

/** RFC 4180-ish CSV parser: quoted fields, escaped quotes, CRLF, embedded newlines. */
export function parseCsv(text: string): ParsedCsv {
  const clean = (text ?? "").replace(/^\uFEFF/, "");
  if (clean.trim().length === 0) throw new Error("CSV is empty.");
  if (BufferByteLength(clean) > IMPORT_CSV_MAX_BYTES) {
    throw new Error(`CSV is too large (${IMPORT_CSV_MAX_BYTES} bytes maximum). Split the file and import it in parts.`);
  }

  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length > 0) throw new Error(`Malformed CSV: unexpected quote at position ${i}.`);
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((v) => v.trim().length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error("Malformed CSV: unterminated quoted field.");
  row.push(field);
  if (row.some((v) => v.trim().length > 0)) rows.push(row);
  if (rows.length === 0) throw new Error("CSV has no header row.");
  return { header: rows[0].map((h) => h.trim().toLowerCase()), rows: rows.slice(1) };
}

function BufferByteLength(text: string): number {
  // TextEncoder is available in Workers and in Node 18+.
  return new TextEncoder().encode(text).length;
}

export function validateHeader(header: string[]): string[] {
  const seen = new Set<string>();
  for (const name of header) {
    if (!name) throw new Error("CSV header contains an empty column name.");
    if (seen.has(name)) throw new Error(`CSV header has a duplicate column: ${name}.`);
    seen.add(name);
    if (!ALLOWED_CSV_COLUMNS.has(name)) {
      throw new Error(
        `Unknown CSV column: ${name}. Allowed columns are ${[...ALLOWED_CSV_COLUMNS].join(", ")}.`,
      );
    }
  }
  const missing = REQUIRED_CSV_COLUMNS.filter((c) => !seen.has(c));
  if (missing.length > 0) {
    throw new Error(`CSV is missing required column(s): ${missing.join(", ")}. Required: ${REQUIRED_CSV_COLUMNS.join(", ")}.`);
  }
  return header;
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function cleanText(value: string, max: number): string {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length > max) return trimmed.slice(0, max);
  // Imported text is data. Strip control characters so it cannot smuggle
  // terminal/log control sequences; it is never interpreted as instructions.
  return trimmed.replace(/[\u0000-\u001f\u007f]/g, " ");
}

/** Validate every data row. Invalid rows are recorded, not silently dropped. */
export function planImport(csvText: string): ImportPlan {
  const { header, rows } = parseCsv(csvText);
  validateHeader(header);
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new Error(`CSV has too many rows (${rows.length}). The maximum is ${IMPORT_MAX_ROWS}.`);
  }
  const idx = new Map(header.map((h, i) => [h, i]));
  const valid: ValidImportRow[] = [];
  const invalid: InvalidImportRow[] = [];
  const orderNumbers = new Set<string>();

  rows.forEach((cells, i) => {
    const rowNumber = i + 2; // 1-based, including the header line
    if (cells.length !== header.length) {
      invalid.push({ rowNumber, reason: `expected ${header.length} columns, found ${cells.length}` });
      return;
    }
    const get = (name: string) => cleanText(cells[idx.get(name) ?? -1] ?? "", 200);
    const orderNumber = get("order_number");
    const customerId = get("customer_id");
    const productId = get("product_id");
    const quantityRaw = get("quantity");
    const orderDate = get("order_date");
    const orderStatus = get("order_status");

    if (!orderNumber) return invalid.push({ rowNumber, reason: "order_number is required" });
    if (!customerId) return invalid.push({ rowNumber, reason: "customer_id is required" });
    if (!productId) return invalid.push({ rowNumber, reason: "product_id is required" });
    if (orderNumbers.has(orderNumber)) {
      return invalid.push({ rowNumber, reason: `duplicate order_number in this import: ${orderNumber}` });
    }
    const quantity = Number(quantityRaw);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      return invalid.push({ rowNumber, reason: `quantity must be an integer from 1 to 1000 (got "${quantityRaw}")` });
    }
    if (orderDate && !isValidDate(orderDate)) {
      return invalid.push({ rowNumber, reason: `order_date must be a real date in YYYY-MM-DD format (got "${orderDate}")` });
    }
    if (orderStatus && !ALLOWED_ORDER_STATUSES.has(orderStatus)) {
      return invalid.push({ rowNumber, reason: `order_status must be one of paid, shipped, delivered (got "${orderStatus}")` });
    }
    orderNumbers.add(orderNumber);
    valid.push({
      rowNumber,
      order_number: orderNumber,
      customer_id: customerId,
      product_id: productId,
      quantity,
      ...(orderDate ? { order_date: orderDate } : {}),
      ...(orderStatus ? { order_status: orderStatus as "paid" | "shipped" | "delivered" } : {}),
    });
  });

  return { header, rows: valid, invalidRows: invalid, totalRows: rows.length };
}

/**
 * Tenant pre-queue validation: a row may only enter the queue if its customer_id
 * AND product_id both exist INSIDE the caller's organization. Ids that only exist
 * for another tenant are simply unknown here (never looked up cross-tenant), so the
 * row is rejected before anything is queued. Returns surviving rows + reasons.
 */
export function applyCustomerProductValidation(
  rows: ValidImportRow[],
  knownCustomerIds: string[],
  knownProductIds: string[],
): { valid: ValidImportRow[]; invalidRows: InvalidImportRow[] } {
  const customers = new Set(knownCustomerIds);
  const products = new Set(knownProductIds);
  const valid: ValidImportRow[] = [];
  const invalidRows: InvalidImportRow[] = [];
  for (const row of rows) {
    if (customers.has(row.customer_id) && products.has(row.product_id)) {
      valid.push(row);
    } else {
      invalidRows.push({
        rowNumber: row.rowNumber,
        reason: `unknown customer_id or product_id for this company (customer_id=${row.customer_id}, product_id=${row.product_id})`,
      });
    }
  }
  return { valid, invalidRows };
}

/**
 * Full upload plan: structural validation (planImport) followed by tenant
 * validation (customer/product must exist in the caller's organization). The
 * returned plan is what gets queued; rows failing tenant validation are recorded
 * as failed rows here and never reach the queue.
 */
async function resolveImportPlan(tenant: TenantContext, csvText: string): Promise<ImportPlan> {
  const plan = planImport(csvText);
  const invalidRows = [...plan.invalidRows];
  let rows = plan.rows;
  if (rows.length > 0) {
    const customerIds = [...new Set(rows.map((r) => r.customer_id))];
    const productIds = [...new Set(rows.map((r) => r.product_id))];
    const resolved = await forTenant(tenant, async (sql) => {
      const customerRows = await sql<{ customer_id: string }>(
        `SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
        [tenant.orgId, customerIds],
      );
      const productRows = await sql<{ product_id: string }>(
        `SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY($2::text[])`,
        [tenant.orgId, productIds],
      );
      const customers = new Set(customerRows.map((r) => String(r.customer_id)));
      const products = new Set(productRows.map((r) => String(r.product_id)));
      const valid: ValidImportRow[] = [];
      const invalid: InvalidImportRow[] = [];
      for (const row of rows) {
        if (customers.has(row.customer_id) && products.has(row.product_id)) {
          valid.push(row);
        } else {
          invalid.push({
            rowNumber: row.rowNumber,
            reason: `unknown customer_id or product_id for this company (customer_id=${row.customer_id}, product_id=${row.product_id})`,
          });
        }
      }
      return { valid, invalid };
    });
    rows = resolved.valid;
    invalidRows.push(...resolved.invalid);
  }
  return { header: plan.header, rows, invalidRows, totalRows: plan.totalRows };
}

/**
 * Import counter semantics (kept explicit so finalize/status stay consistent):
 * - total_rows      = rows in the CSV (valid + invalid at upload time).
 * - processed_rows  = rows with a terminal outcome (succeeded/failed/refused), including
 *                     rows rejected at upload validation. Every row is counted exactly once.
 * - successful_rows = rows that produced a persisted order.
 * - failed_rows     = rows that ended failed/refused/invalid (never double-counted).
 * Final status is derived from counters when processed_rows >= total_rows.
 */
export function computeInitialImportStatus(validRows: number, invalidRows: number): ImportStatus {
  if (validRows > 0) return "queued";
  if (invalidRows > 0) return "completed_with_errors";
  return "failed";
}

export function splitIntoBatches<T>(rows: T[], size = IMPORT_BATCH_SIZE): T[][] {
  if (size < 1) throw new Error("Batch size must be positive.");
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export const importRowSchema = z.object({
  rowNumber: z.number().int().min(2),
  order_number: z.string().min(1).max(100),
  customer_id: z.string().min(1).max(100),
  product_id: z.string().min(1).max(100),
  quantity: z.number().int().min(1).max(1000),
  order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  order_status: z.enum(["paid", "shipped", "delivered"]).optional(),
});

export const importMessageSchema = z.object({
  v: z.literal(1),
  importId: z.string().min(1).max(120),
  orgId: z.string().min(1).max(120),
  userId: z.string().min(1).max(120),
  requestId: z.string().min(1).max(120),
  // Producer-stamped trusted routing metadata only (never credentials/org ids chosen by a caller).
  tier: z.enum(["shared", "dedicated"]).optional(),
  rows: z.array(importRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

export function buildImportMessages(input: {
  importId: string;
  orgId: string;
  userId: string;
  requestId: string;
  tier: "shared" | "dedicated";
  rows: ValidImportRow[];
}): ImportMessage[] {
  return splitIntoBatches(input.rows).map((rows) => ({
    v: 1 as const,
    importId: input.importId,
    orgId: input.orgId,
    userId: input.userId,
    requestId: input.requestId,
    tier: input.tier,
    rows,
  }));
}

export function stableOrderId(importId: string, rowNumber: number): string {
  return `imp-${importId}-${rowNumber}`;
}

export function canImport(role: string): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

function normalizeRole(role: string | undefined | null): "admin" | "member" {
  return role === "owner" || role === "admin" ? "admin" : "member";
}

// ---------------------------------------------------------------------------
// Production dependencies (Neon + D1). The consumer core below takes an
// interface so tests can prove idempotency and refusal without a live database.
// ---------------------------------------------------------------------------

export type ImportTenant = Pick<TenantContext, "orgId" | "userId" | "role" | "tier" | "databaseBinding">;

async function resolveEnvelopeTenant(orgId: string, userId: string): Promise<ImportTenant | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  const routing = await env.DB.prepare("SELECT tier, database_binding FROM tenants WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: string; database_binding: string | null }>();
  return {
    orgId,
    userId,
    role: normalizeRole(row.role),
    tier: (routing?.tier === "dedicated" ? "dedicated" : "shared") as TenantTier,
    databaseBinding: routing?.database_binding ?? null,
  };
}

type ImportRecord = {
  importId: string;
  userId: string;
  status: ImportStatus;
  totalRows: number;
};

async function resolveTenantRouting(orgId: string): Promise<{ tier: TenantTier; databaseBinding: string | null }> {
  const row = await env.DB.prepare("SELECT tier, database_binding FROM tenants WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: string; database_binding: string | null }>();
  return {
    tier: (row?.tier === "dedicated" ? "dedicated" : "shared") as TenantTier,
    databaseBinding: row?.database_binding ?? null,
  };
}

async function getRowStatusRecord(tenant: ImportTenant, importId: string, rowNumber: number): Promise<ImportRowStatus | null> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ status: ImportRowStatus }>(
      `SELECT status FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3 LIMIT 1`,
      [tenant.orgId, importId, rowNumber],
    );
    return rows[0]?.status ?? null;
  });
}

async function getImportRecord(tenant: ImportTenant, importId: string): Promise<ImportRecord | null> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ import_id: string; user_id: string; status: ImportStatus; total_rows: number }>(
      `SELECT import_id, user_id, status, total_rows FROM imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [tenant.orgId, importId],
    );
    if (rows.length === 0) return null;
    return { importId: String(rows[0].import_id), userId: String(rows[0].user_id), status: rows[0].status, totalRows: Number(rows[0].total_rows) };
  });
}

async function lockImportRowTx(
  sql: <T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>,
  tenant: ImportTenant,
  importId: string,
): Promise<boolean> {
  // Serialize all counter/status mutations per import. Lock order: imports row (parent) first.
  const rows = await sql<{ import_id: string }>(
    `SELECT import_id FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE`,
    [tenant.orgId, importId],
  );
  return rows.length > 0;
}

async function recomputeImportCountersTx(
  sql: <T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>,
  tenant: ImportTenant,
  importId: string,
): Promise<void> {
  // Single authoritative counter strategy: recompute from row states. Caller must hold import row lock.
  await sql(
    `WITH counts AS (
       SELECT
         COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
         (COUNT(*) FILTER (WHERE status = 'failed') + COUNT(*) FILTER (WHERE status = 'refused'))::int AS failed,
         COUNT(*) FILTER (WHERE status IN ('pending','processing'))::int AS remaining
       FROM import_rows
       WHERE org_id = $1 AND import_id = $2
     )
     UPDATE imports i
     SET processed_rows = c.succeeded + c.failed,
         successful_rows = c.succeeded,
         failed_rows = c.failed,
         status = CASE
           WHEN i.status = 'refused' THEN i.status
           WHEN c.remaining = 0 AND (c.succeeded + c.failed) >= i.total_rows AND c.succeeded > 0 AND c.failed > 0 THEN 'completed_with_errors'
           WHEN c.remaining = 0 AND (c.succeeded + c.failed) >= i.total_rows AND c.succeeded = 0 AND c.failed > 0 THEN 'failed'
           WHEN c.remaining = 0 AND (c.succeeded + c.failed) >= i.total_rows THEN 'completed'
           WHEN (c.succeeded + c.failed) > 0 AND i.status = 'queued' THEN 'processing'
           ELSE i.status
         END,
         completed_at = CASE
           WHEN i.status = 'refused' THEN i.completed_at
           WHEN c.remaining = 0 AND (c.succeeded + c.failed) >= i.total_rows THEN COALESCE(i.completed_at, now())
           ELSE i.completed_at
         END,
         updated_at = now()
     FROM counts c
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [tenant.orgId, importId],
  );
}

export async function markRowSucceeded(tenant: ImportTenant, importId: string, rowNumber: number, orderId: string): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    if (!(await lockImportRowTx(sql as any, tenant, importId))) return false;
    // Only pending/processing rows may transition to succeeded. Never resurrect failed/refused rows.
    const updated = await sql<{ row_number: number }>(
      `UPDATE import_rows
       SET status = 'succeeded', order_id = $4, failure_reason = NULL, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND row_number = $3 AND status IN ('pending', 'processing')
       RETURNING row_number`,
      [tenant.orgId, importId, rowNumber, orderId],
    );
    if (updated.length === 0) return false;
    await recomputeImportCountersTx(sql as any, tenant, importId);
    return true;
  });
}

export async function markRowFailed(tenant: ImportTenant, importId: string, rowNumber: number, reason: string): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    if (!(await lockImportRowTx(sql as any, tenant, importId))) return false;
    // Only pending/processing rows may transition to failed. Never overwrite succeeded/refused.
    const updated = await sql<{ row_number: number }>(
      `UPDATE import_rows
       SET status = 'failed', failure_reason = $4, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND row_number = $3 AND status IN ('pending', 'processing')
       RETURNING row_number`,
      [tenant.orgId, importId, rowNumber, reason.slice(0, 500)],
    );
    if (updated.length === 0) return false;
    await recomputeImportCountersTx(sql as any, tenant, importId);
    return true;
  });
}

export async function refuseImport(tenant: ImportTenant, importId: string, reason: string): Promise<void> {
  await forTenant(tenant, async (sql) => {
    if (!(await lockImportRowTx(sql as any, tenant, importId))) return;
    await sql(
      `UPDATE import_rows SET status = 'refused', failure_reason = $3, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND status IN ('pending', 'processing')`,
      [tenant.orgId, importId, reason.slice(0, 500)],
    );
    // Recompute from authoritative row states under lock; then mark refused terminal.
    await recomputeImportCountersTx(sql as any, tenant, importId);
    await sql(
      `UPDATE imports
       SET status = 'refused', completed_at = COALESCE(completed_at, now()), error_summary = $3, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND status <> 'refused'`,
      [tenant.orgId, importId, reason.slice(0, 500)],
    );
  });
}

export async function finalizeImport(tenant: ImportTenant, importId: string): Promise<ImportStatus | null> {
  return forTenant(tenant, async (sql) => {
    if (!(await lockImportRowTx(sql as any, tenant, importId))) return null;
    await recomputeImportCountersTx(sql as any, tenant, importId);
    const rows = await sql<{ status: ImportStatus }>(
      `SELECT status FROM imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [tenant.orgId, importId],
    );
    return rows[0]?.status ?? null;
  });
}

export type ImportConsumerDeps = {
  resolveTenant: (orgId: string, userId: string) => Promise<ImportTenant | null>;
  /** Trusted routing lookup (no membership). Used to locate an import record when membership is gone. */
  resolveRouting: (orgId: string) => Promise<{ tier: TenantTier; databaseBinding: string | null }>;
  getImport: (tenant: ImportTenant, importId: string) => Promise<ImportRecord | null>;
  getRowStatus: (tenant: ImportTenant, importId: string, rowNumber: number) => Promise<ImportRowStatus | null>;
  createOrderForRow: (tenant: ImportTenant, row: ValidImportRow, orderId: string) => Promise<{ order_id: string }>;
  markRowSucceeded: (tenant: ImportTenant, importId: string, rowNumber: number, orderId: string) => Promise<boolean>;
  markRowFailed: (tenant: ImportTenant, importId: string, rowNumber: number, reason: string) => Promise<boolean>;
  refuseImport: (tenant: ImportTenant, importId: string, reason: string) => Promise<void>;
  finalizeImport: (tenant: ImportTenant, importId: string) => Promise<ImportStatus | null>;
  log?: (message: string) => void;
};

export function isTransientError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return [
    "econnreset",
    "econnrefused",
    "etimedout",
    "timeout",
    "timed out",
    "connection terminated",
    "connection error",
    "connection closed",
    "deadlock",
    "too many connections",
    "server closed the connection",
    "fetch failed",
    "network",
    "503",
    "502",
    "504",
    "service unavailable",
    "database is locked",
  ].some((needle) => message.includes(needle));
}

export async function processImportMessage(
  raw: unknown,
  deps: ImportConsumerDeps,
  inject: InjectFn = shouldInject,
): Promise<"acked" | "retry"> {
  const parsed = importMessageSchema.safeParse(raw);
  if (!parsed.success) {
    deps.log?.(`Invalid import message (acked): ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
    return "acked";
  }
  const msg = parsed.data;
  const member = await deps.resolveTenant(msg.orgId, msg.userId);
  const routing = member
    ? { tier: member.tier, databaseBinding: member.databaseBinding }
    : await deps.resolveRouting(msg.orgId);
  const tenant: ImportTenant = {
    orgId: msg.orgId,
    userId: msg.userId,
    role: normalizeRole(member?.role),
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
  };
  // The envelope tier is producer-stamped metadata; trusted routing is authoritative.
  if (msg.tier && msg.tier !== routing.tier) {
    await deps.refuseImport(tenant, msg.importId, "Import envelope routing does not match the tenant's current database routing.");
    return "acked";
  }
  const imp = await deps.getImport(tenant, msg.importId);
  if (!imp) {
    deps.log?.(`Import not found (acked): ${msg.importId}`);
    return "acked";
  }
  if (["completed", "completed_with_errors", "refused", "failed"].includes(imp.status)) return "acked";
  if (imp.userId !== msg.userId) {
    await deps.refuseImport(tenant, msg.importId, "Envelope user does not match the import owner.");
    return "acked";
  }
  if (!member) {
    await deps.refuseImport(tenant, msg.importId, "The user who started this import is no longer a member of the company.");
    return "acked";
  }
  if (!canImport(member.role)) {
    await deps.refuseImport(tenant, msg.importId, "The user who started this import no longer has permission to import orders.");
    return "acked";
  }

  for (const row of msg.rows) {
    try {
      const rowStatus = await deps.getRowStatus(tenant, msg.importId, row.rowNumber);
      // Terminal rows (succeeded/failed/refused) must not be recreated or double-counted.
      // Missing row means nothing to do.
      if (rowStatus && rowStatus !== "pending" && rowStatus !== "processing") {
        continue;
      }
      if (inject("transient", { orgId: msg.orgId, importId: msg.importId })) {
        throw new Error("Injected transient timeout (test mode).");
      }
      const order = await deps.createOrderForRow(tenant, row, stableOrderId(msg.importId, row.rowNumber));
      if (inject("after-order", { orgId: msg.orgId, importId: msg.importId })) {
        throw new Error("Injected timeout after order persisted (test mode).");
      }
      await deps.markRowSucceeded(tenant, msg.importId, row.rowNumber, String(order.order_id));
    } catch (error) {
      if (isTransientError(error)) throw error; // queue retries; completed rows are idempotent
      const reason = error instanceof Error ? error.message : String(error);
      await deps.markRowFailed(tenant, msg.importId, row.rowNumber, reason);
    }
  }
  await deps.finalizeImport(tenant, msg.importId);
  return "acked";
}

export async function processDlqMessage(
  raw: unknown,
  deps: ImportConsumerDeps,
): Promise<"acked" | "retry"> {
  const parsed = importMessageSchema.safeParse(raw);
  if (!parsed.success) {
    deps.log?.("Invalid dead-letter message (acked).");
    return "acked";
  }
  const msg = parsed.data;
  const member = await deps.resolveTenant(msg.orgId, msg.userId);
  const routing = member
    ? { tier: member.tier, databaseBinding: member.databaseBinding }
    : await deps.resolveRouting(msg.orgId);
  const tenant: ImportTenant = {
    orgId: msg.orgId,
    userId: msg.userId,
    role: normalizeRole(member?.role),
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
  };
  // If a tier was stamped by the producer, it must match trusted routing.
  if (msg.tier && msg.tier !== routing.tier) {
    await deps.refuseImport(tenant, msg.importId, "Import envelope routing does not match the tenant's current database routing.");
    return "acked";
  }
  const imp = await deps.getImport(tenant, msg.importId);
  if (!imp) {
    deps.log?.(`Dead-letter import not found (acked): ${msg.importId}`);
    return "acked";
  }
  if (["completed", "completed_with_errors", "refused", "failed"].includes(imp.status)) return "acked";
  for (const row of msg.rows) {
    await deps.markRowFailed(tenant, msg.importId, row.rowNumber, "Dead-lettered after exhausting queue retries.");
  }
  await deps.finalizeImport(tenant, msg.importId);
  return "acked";
}

export function productionDeps(): ImportConsumerDeps {
  return {
    // Re-resolve membership AND database routing from trusted state on every message.
    resolveTenant: async (orgId, userId) => resolveEnvelopeTenant(orgId, userId),
    // Routing-only lookup (trusted) for cases like DLQ where membership may be gone.
    resolveRouting: async (orgId) => resolveTenantRouting(orgId),
    getImport: async (tenant, importId) => getImportRecord(tenant, importId),
    getRowStatus: async (tenant, importId, rowNumber) => getRowStatusRecord(tenant, importId, rowNumber),
    createOrderForRow: async (tenant, row, orderId) => {
      const order = await createOrder(tenant as TenantRef, {
        order_id: orderId,
        order_number: row.order_number,
        customer_id: row.customer_id,
        order_date: row.order_date,
        order_status: row.order_status,
        items: [{ product_id: row.product_id, quantity: row.quantity }],
      });
      return { order_id: String(order.order_id ?? orderId) };
    },
    markRowSucceeded: async (tenant, importId, rowNumber, orderId) => markRowSucceeded(tenant, importId, rowNumber, orderId),
    markRowFailed: async (tenant, importId, rowNumber, reason) => markRowFailed(tenant, importId, rowNumber, reason),
    refuseImport: async (tenant, importId, reason) => refuseImport(tenant, importId, reason),
    finalizeImport: async (tenant, importId) => finalizeImport(tenant, importId),
  };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Producer: create the import record and enqueue the batches.
// ---------------------------------------------------------------------------

export type CreateImportResult = {
  importId: string;
  status: ImportStatus;
  totalRows: number;
  queuedRows: number;
  invalidRows: number;
  batches: number;
  message: string;
};

export type ImportBatchStatus = "prepared" | "enqueued" | "send_failed";

export type ImportBatchRecord = {
  batchIndex: number;
  rowNumbers: number[];
  status: ImportBatchStatus;
  attempts: number;
};

export async function sendImportBatches(
  messages: ImportMessage[],
  send: (message: ImportMessage) => Promise<void>,
  batchSize = 25,
): Promise<{ sent: number; error: Error | null }> {
  let sent = 0;
  try {
    for (let i = 0; i < messages.length; i += batchSize) {
      const chunk = messages.slice(i, i + batchSize);
      await Promise.all(chunk.map((message) => send(message)));
      sent += chunk.length;
    }
    return { sent, error: null };
  } catch (error) {
    return { sent, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** Durable checkpoint: mark a prepared batch as enqueued after producer ack. */
export async function markBatchEnqueued(tenant: TenantContext | ImportTenant, importId: string, batchIndex: number): Promise<void> {
  await forTenant(tenant, async (sql) => {
    await lockImportRowTx(sql as any, tenant as ImportTenant, importId);
    await sql(
      `UPDATE import_batches
       SET status = 'enqueued', enqueued_at = COALESCE(enqueued_at, now()), updated_at = now(), last_error = ''
       WHERE org_id = $1 AND import_id = $2 AND batch_index = $3 AND status <> 'enqueued'`,
      [tenant.orgId, importId, batchIndex],
    );
    await sql(
      `UPDATE imports SET enqueued_batches = (
         SELECT COUNT(*)::int FROM import_batches WHERE org_id = $1 AND import_id = $2 AND status = 'enqueued'
       ), updated_at = now()
       WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, importId],
    );
  });
}

export async function markBatchSendFailed(tenant: TenantContext | ImportTenant, importId: string, batchIndex: number, error: string): Promise<void> {
  await forTenant(tenant, async (sql) => {
    await lockImportRowTx(sql as any, tenant as ImportTenant, importId);
    await sql(
      `UPDATE import_batches
       SET status = 'send_failed', attempts = attempts + 1, last_error = $4, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND batch_index = $3 AND status <> 'enqueued'`,
      [tenant.orgId, importId, batchIndex, error.slice(0, 500)],
    );
  });
}

/**
 * Compensation for partial/total queue send failure. Only rows belonging to
 * DURABLY NON-ENQUEUED batches (send_failed / prepared identified as unsent) are
 * marked failed. Enqueued batches remain processable. Recompute is authoritative/idempotent.
 */
export async function compensateEnqueueFailure(
  tenant: TenantContext | ImportTenant,
  importId: string,
  unsentBatchIndexes: number[],
  reason: string,
): Promise<ImportStatus> {
  return forTenant(tenant, async (sql) => {
    if (!(await lockImportRowTx(sql as any, tenant as ImportTenant, importId))) return "failed" as ImportStatus;
    if (unsentBatchIndexes.length > 0) {
      await sql(
        `UPDATE import_rows r
         SET status = 'failed', failure_reason = $4, updated_at = now()
         WHERE r.org_id = $1 AND r.import_id = $2 AND r.status = 'pending'
           AND r.batch_index = ANY($3::int[])
           AND EXISTS (
             SELECT 1 FROM import_batches b
             WHERE b.org_id = r.org_id AND b.import_id = r.import_id AND b.batch_index = r.batch_index
               AND b.status <> 'enqueued'
           )`,
        [tenant.orgId, importId, unsentBatchIndexes, "Not queued because queue send failed."],
      );
      await sql(
        `UPDATE import_batches SET status = 'send_failed', last_error = $4, updated_at = now()
         WHERE org_id = $1 AND import_id = $2 AND batch_index = ANY($3::int[]) AND status <> 'enqueued'`,
        [tenant.orgId, importId, unsentBatchIndexes, reason.slice(0, 500)],
      );
    }

    // Recompute counters from row states under lock.
    await recomputeImportCountersTx(sql as any, tenant as ImportTenant, importId);
    // Apply enqueue failure metadata without regressing terminal status.
    await sql(
      `UPDATE imports
       SET error_summary = $3,
           enqueue_state = CASE WHEN $4::boolean THEN 'enqueue_failed' ELSE enqueue_state END,
           last_enqueue_error = $3,
           updated_at = now()
       WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, importId, reason.slice(0, 500), unsentBatchIndexes.length > 0],
    );
    const rows = await sql<{ status: ImportStatus }>(
      `SELECT status FROM imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [tenant.orgId, importId],
    );
    return (rows[0]?.status ?? "failed") as ImportStatus;
  });
}

export async function createImport(
  tenant: TenantContext,
  csv: string,
  requestId: string,
): Promise<CreateImportResult> {
  const importId = buildImportId();
  const plan = await resolveImportPlan(tenant, csv);

  if (plan.totalRows === 0 && plan.invalidRows.length === 0) {
    throw new Error("CSV contained no import rows.");
  }

  const messages = buildImportMessages({
    orgId: tenant.orgId,
    userId: tenant.userId,
    importId,
    requestId,
    tier: tenant.tier,
    rows: plan.rows,
  });

  const initialStatus = computeInitialImportStatus(plan.rows.length, plan.invalidRows.length);

  await forTenant(tenant, async (sql) => {
    await sql(
      `INSERT INTO imports (org_id, import_id, user_id, status, total_rows, processed_rows, successful_rows, failed_rows, error_summary, completed_at, total_batches, enqueued_batches, enqueue_state, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $6, $7, CASE WHEN $8::boolean THEN now() ELSE NULL END, $9, 0, $10, now())`,
      [
        tenant.orgId,
        importId,
        tenant.userId,
        initialStatus,
        plan.totalRows,
        plan.invalidRows.length,
        plan.invalidRows.length > 0 ? `${plan.invalidRows.length} row(s) failed validation before enqueue.` : "",
        initialStatus === "completed_with_errors",
        messages.length,
        messages.length === 0 ? "enqueued" : "pending",
      ],
    );

    for (const row of plan.invalidRows) {
      await sql(
        `INSERT INTO import_rows (org_id, import_id, row_number, status, failure_reason, batch_index)
         VALUES ($1, $2, $3, 'failed', $4, NULL)`,
        [tenant.orgId, importId, row.rowNumber, row.reason],
      );
    }
    for (let batchIndex = 0; batchIndex < messages.length; batchIndex++) {
      const msg = messages[batchIndex];
      const rowNumbers = msg.rows.map((r) => r.rowNumber);
      await sql(
        `INSERT INTO import_batches (org_id, import_id, batch_index, row_numbers, rows_json, status, attempts, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'prepared', 0, now())`,
        [tenant.orgId, importId, batchIndex, rowNumbers, JSON.stringify(msg.rows)],
      );
      for (const row of msg.rows) {
        await sql(
          `INSERT INTO import_rows (org_id, import_id, row_number, status, batch_index)
           VALUES ($1, $2, $3, 'pending', $4)`,
          [tenant.orgId, importId, row.rowNumber, batchIndex],
        );
      }
    }
  });

  const queue = (env as unknown as { ORDER_IMPORTS?: { send: (message: unknown) => Promise<void> } }).ORDER_IMPORTS;
  if (!queue) throw new Error("ORDER_IMPORTS queue binding is not configured.");

  // Durable state before sends. Crash here leaves batches 'prepared' for reconciliation.
  await forTenant(tenant, async (sql) => {
    await sql(`UPDATE imports SET enqueue_state = 'enqueuing', updated_at = now() WHERE org_id = $1 AND import_id = $2 AND enqueue_state = 'pending'`, [tenant.orgId, importId]);
  });

  let sentBatches = 0;
  let sendError: Error | null = null;
  for (let batchIndex = 0; batchIndex < messages.length; batchIndex++) {
    try {
      await queue.send(messages[batchIndex]);
      // Durable checkpoint AFTER producer ack. Crash window: send accepted but checkpoint not written =>
      // batch remains 'prepared' (uncertain). Reconciler may re-enqueue; consumer is idempotent.
      await markBatchEnqueued(tenant, importId, batchIndex);
      sentBatches += 1;
    } catch (error) {
      sendError = error instanceof Error ? error : new Error(String(error));
      await markBatchSendFailed(tenant, importId, batchIndex, sendError.message).catch(() => {});
      break;
    }
  }

  if (sendError) {
    const unsentBatchIndexes = messages.slice(sentBatches).map((_, i) => sentBatches + i); // includes failed batch; enqueued excluded by DB condition
    const sentRows = messages.slice(0, sentBatches).reduce((n, m) => n + m.rows.length, 0);
    const reason = `Queue send failed after ${sentBatches} of ${messages.length} batch(es): ${sendError.message}`;
    const finalStatus = await compensateEnqueueFailure(tenant, importId, unsentBatchIndexes, reason);
    return {
      importId,
      status: finalStatus,
      totalRows: plan.totalRows,
      queuedRows: sentRows,
      invalidRows: plan.invalidRows.length,
      batches: sentBatches,
      message: reason,
    };
  }

  await forTenant(tenant, async (sql) => {
    await sql(`UPDATE imports SET enqueue_state = 'enqueued', enqueued_batches = $3, last_enqueue_error = '', updated_at = now() WHERE org_id = $1 AND import_id = $2`, [tenant.orgId, importId, messages.length]);
  });

  const status: ImportStatus = plan.rows.length === 0 ? "completed_with_errors" : "queued";
  return {
    importId,
    status,
    totalRows: plan.totalRows,
    queuedRows: plan.rows.length,
    invalidRows: plan.invalidRows.length,
    batches: messages.length,
    message:
      plan.rows.length === 0
        ? "No valid rows were queued. Check the import status for row-level errors."
        : `Queued ${plan.rows.length} row(s) in ${messages.length} batch(es).`,
  };
}

export type RecoveryResult = {
  importId: string;
  action: "reenqueued" | "finalized" | "skipped" | "failed_rows" | "lease_busy";
  batchesReenqueued: number;
  batchesFailed: number;
  finalizedStatus?: ImportStatus | null;
  note: string;
};

type ReconcileBatchRow = { batch_index: number; row_numbers: number[]; status: ImportBatchStatus; attempts: number };

async function listStaleBatchCandidates(tenant: ImportTenant, importId: string, staleBeforeIso: string, limit: number): Promise<ReconcileBatchRow[]> {
  return forTenant(tenant, async (sql) => {
    return sql<ReconcileBatchRow>(
      `SELECT batch_index, row_numbers, status, attempts
       FROM import_batches
       WHERE org_id = $1 AND import_id = $2
         AND status IN ('prepared','send_failed')
         AND (lease_until IS NULL OR lease_until < $3::timestamptz)
       ORDER BY batch_index ASC
       LIMIT $4`,
      [tenant.orgId, importId, staleBeforeIso, limit],
    );
  });
}

export async function claimImportLease(tenant: ImportTenant, importId: string, leaseOwner: string, leaseMs: number): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ import_id: string }>(
      `UPDATE imports
       SET lease_owner = $3, lease_until = now() + ($4::text || ' milliseconds')::interval, updated_at = now()
       WHERE org_id = $1 AND import_id = $2
         AND status IN ('queued','processing')
         AND (lease_until IS NULL OR lease_until < now() OR lease_owner = $3)
       RETURNING import_id`,
      [tenant.orgId, importId, leaseOwner, String(leaseMs)],
    );
    return rows.length > 0;
  });
}

export async function claimBatchLease(tenant: ImportTenant, importId: string, batchIndex: number, leaseOwner: string, leaseMs: number): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ batch_index: number }>(
      `UPDATE import_batches
       SET lease_owner = $3, lease_until = now() + ($4::text || ' milliseconds')::interval, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND batch_index = $5
         AND status IN ('prepared','send_failed')
         AND (lease_until IS NULL OR lease_until < now() OR lease_owner = $3)
       RETURNING batch_index`,
      [tenant.orgId, importId, leaseOwner, String(leaseMs), batchIndex],
    );
    return rows.length > 0;
  });
}

export async function releaseImportLease(tenant: ImportTenant, importId: string, leaseOwner: string): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ import_id: string }>(
      `UPDATE imports
       SET lease_owner = NULL, lease_until = NULL, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND lease_owner = $3
       RETURNING import_id`,
      [tenant.orgId, importId, leaseOwner],
    );
    return rows.length > 0;
  });
}

export async function releaseBatchLease(tenant: ImportTenant, importId: string, batchIndex: number, leaseOwner: string): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ batch_index: number }>(
      `UPDATE import_batches
       SET lease_owner = NULL, lease_until = NULL, updated_at = now()
       WHERE org_id = $1 AND import_id = $2 AND batch_index = $3 AND lease_owner = $4
       RETURNING batch_index`,
      [tenant.orgId, importId, batchIndex, leaseOwner],
    );
    return rows.length > 0;
  });
}

async function loadBatchRows(tenant: ImportTenant, importId: string, rowNumbers: number[]): Promise<ValidImportRow[]> {
  if (rowNumbers.length === 0) return [];
  return forTenant(tenant, async (sql) => {
    // Primary source is batch payload (rows_json) stored at enqueue planning time (migration 0012).
    const allRows = await sql<{ rows_json: unknown }>(
      `SELECT rows_json FROM import_batches WHERE org_id = $1 AND import_id = $2 ORDER BY batch_index ASC`,
      [tenant.orgId, importId],
    );
    const wanted = new Set(rowNumbers);
    const out: ValidImportRow[] = [];
    for (const r of allRows) {
      const raw = r.rows_json;
      const payload = Array.isArray(raw) ? (raw as any[]) : (typeof raw === "string" ? (JSON.parse(raw) as any[]) : []);
      for (const item of payload) {
        const rowNumber = Number((item as any).rowNumber);
        if (!wanted.has(rowNumber)) continue;
        out.push({
          rowNumber,
          order_number: String((item as any).order_number ?? ""),
          customer_id: String((item as any).customer_id ?? ""),
          product_id: String((item as any).product_id ?? ""),
          quantity: Number((item as any).quantity ?? 0),
          order_date: (item as any).order_date == null ? undefined : String((item as any).order_date).slice(0, 10),
          order_status: (item as any).order_status == null ? undefined : ((item as any).order_status as any),
        });
      }
    }
    // Keep only rows still pending (idempotency/dedupe).
    const pending = await sql<{ row_number: number }>(
      `SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[]) AND status = 'pending'`,
      [tenant.orgId, importId, rowNumbers],
    );
    const pendingSet = new Set(pending.map((p) => Number(p.row_number)));
    return out.filter((r) => pendingSet.has(r.rowNumber)).sort((a, b) => a.rowNumber - b.rowNumber);
  });
}

export async function reconcileImport(
  tenant: TenantContext | ImportTenant,
  importId: string,
  opts?: { staleMs?: number; leaseMs?: number; limitBatches?: number; leaseOwner?: string; send?: (msg: ImportMessage) => Promise<void>; requestId?: string; userId?: string },
): Promise<RecoveryResult> {
  const staleMs = Math.max(30_000, opts?.staleMs ?? 120_000);
  const leaseMs = Math.max(30_000, opts?.leaseMs ?? 60_000);
  const limitBatches = Math.min(Math.max(1, opts?.limitBatches ?? 10), 50);
  const leaseOwner = (opts?.leaseOwner ?? `reconciler-${crypto.randomUUID()}`).slice(0, 120);
  const staleBeforeIso = new Date(Date.now() - staleMs).toISOString();

  const imp = await getImportRecord(tenant as ImportTenant, importId);
  if (!imp) return { importId, action: "skipped", batchesReenqueued: 0, batchesFailed: 0, note: "Import not found." };
  if (["completed", "completed_with_errors", "refused", "failed"].includes(imp.status)) {
    return { importId, action: "skipped", batchesReenqueued: 0, batchesFailed: 0, finalizedStatus: imp.status, note: "Import already terminal." };
  }

  // If all rows are terminal, just finalize (C9 recovery).
  const finalized = await finalizeImport(tenant as ImportTenant, importId);
  const after = await getImportRecord(tenant as ImportTenant, importId);
  if (after && ["completed", "completed_with_errors", "refused", "failed"].includes(after.status)) {
    return { importId, action: "finalized", batchesReenqueued: 0, batchesFailed: 0, finalizedStatus: after.status, note: "Finalized terminal-row import." };
  }

  const gotLease = await claimImportLease(tenant as ImportTenant, importId, leaseOwner, leaseMs);
  if (!gotLease) return { importId, action: "lease_busy", batchesReenqueued: 0, batchesFailed: 0, note: "Import lease is busy; another reconciler/worker is active." };

  let reenqueued = 0;
  let failedBatches = 0;
  try {
    const candidates = await listStaleBatchCandidates(tenant as ImportTenant, importId, staleBeforeIso, limitBatches);
    if (candidates.length === 0) {
      // No stale unsent batches; maybe rows are in-flight (enqueued) and being processed.
      return { importId, action: "skipped", batchesReenqueued: 0, batchesFailed: 0, note: "No stale unsent batches; in-flight work may still be processing." };
    }

    const queue = (env as unknown as { ORDER_IMPORTS?: { send: (message: unknown) => Promise<void> } }).ORDER_IMPORTS;
    const send = opts?.send ?? (queue ? (msg: ImportMessage) => queue.send(msg) : null);
    if (!send) return { importId, action: "skipped", batchesReenqueued: 0, batchesFailed: 0, note: "ORDER_IMPORTS queue binding is not configured." };

    for (const batch of candidates) {
      const claimed = await claimBatchLease(tenant as ImportTenant, importId, batch.batch_index, leaseOwner, leaseMs);
      if (!claimed) continue;
      try {
        const rows = await loadBatchRows(tenant as ImportTenant, importId, batch.row_numbers);
        if (rows.length === 0) {
          // Nothing pending in this batch (already terminal) - mark enqueued/settled to avoid loops.
          await forTenant(tenant, async (sql) => {
            await sql(`UPDATE import_batches SET status='enqueued', updated_at=now(), last_error='no pending rows' WHERE org_id=$1 AND import_id=$2 AND batch_index=$3 AND status <> 'enqueued'`, [tenant.orgId, importId, batch.batch_index]);
          });
          continue;
        }
        const msg: ImportMessage = {
          v: 1,
          importId,
          orgId: tenant.orgId,
          userId: opts?.userId ?? imp.userId,
          requestId: opts?.requestId ?? `recovery-${importId}-${batch.batch_index}`,
          tier: (tenant as any).tier,
          rows,
        };
        // Uncertain/prepared batch may already have been sent before a crash: re-enqueue is safe because consumer is idempotent.
        await send(msg);
        await markBatchEnqueued(tenant, importId, batch.batch_index);
        reenqueued += 1;
      } catch (error) {
        const msgErr = error instanceof Error ? error.message : String(error);
        await markBatchSendFailed(tenant, importId, batch.batch_index, msgErr).catch(() => {});
        failedBatches += 1;
        // Do not mark rows failed automatically for transient/uncertain send errors; leave for next reconcile attempt.
        break;
      } finally {
        // Owner-checked release only; never clears another reconciler's lease.
        await releaseBatchLease(tenant as ImportTenant, importId, batch.batch_index, leaseOwner).catch(() => {});
      }
    }

    await finalizeImport(tenant as ImportTenant, importId);
    return {
      importId,
      action: reenqueued > 0 ? "reenqueued" : (failedBatches > 0 ? "skipped" : "skipped"),
      batchesReenqueued: reenqueued,
      batchesFailed: failedBatches,
      finalizedStatus: (await getImportRecord(tenant as ImportTenant, importId))?.status ?? null,
      note: reenqueued > 0
        ? `Re-enqueued ${reenqueued} stale batch(es). Duplicates are safe (idempotent consumer/order IDs).`
        : failedBatches > 0 ? "Batch send failed during reconciliation; will retry later." : "No batches reenqueued.",
    };
  } finally {
    // Release import lease only if we still own it (CAS in SQL). Safe on success/failure paths.
    await releaseImportLease(tenant as ImportTenant, importId, leaseOwner).catch(() => {});
  }
}

export async function listStaleImportsForTenant(tenant: TenantContext | ImportTenant, limit: number, staleMs: number): Promise<string[]> {
  const staleBeforeIso = new Date(Date.now() - Math.max(30_000, staleMs)).toISOString();
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ import_id: string }>(
      `SELECT i.import_id
       FROM imports i
       WHERE i.org_id = $1
         AND i.status IN ('queued','processing')
         AND i.updated_at < $2::timestamptz
       ORDER BY i.updated_at ASC
       LIMIT $3`,
      [tenant.orgId, staleBeforeIso, Math.min(Math.max(1, limit), 50)],
    );
    return rows.map((r) => String(r.import_id));
  });
}
export type ImportStatusResult = {
  importId: string;
  status: ImportStatus;
  totalRows: number;
  processedRows: number;
  successfulRows: number;
  failedRows: number;
  finished: boolean;
  errorSummary: string;
  failureReasons: { rowNumber: number; reason: string }[];
  moreFailures: number;
  createdAt: string;
  completedAt: string | null;
};

export async function getImportStatus(tenant: TenantContext, importId: string): Promise<ImportStatusResult> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{
      import_id: string;
      status: ImportStatus;
      total_rows: number;
      processed_rows: number;
      successful_rows: number;
      failed_rows: number;
      error_summary: string;
      created_at: string;
      completed_at: string | null;
    }>(
      `SELECT import_id, status, total_rows, processed_rows, successful_rows, failed_rows,
              error_summary, created_at, completed_at
       FROM imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [tenant.orgId, importId],
    );
    if (rows.length === 0) throw new Error("Import not found.");
    const r = rows[0];
    const failures = await sql<{ row_number: number; failure_reason: string | null }>(
      `SELECT row_number, failure_reason FROM import_rows
       WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
       ORDER BY row_number ASC LIMIT ${IMPORT_MAX_FAILURES_IN_STATUS}`,
      [tenant.orgId, importId],
    );
    const totalFailures = Number(r.failed_rows);
    return {
      importId: String(r.import_id),
      status: r.status,
      totalRows: Number(r.total_rows),
      processedRows: Number(r.processed_rows),
      successfulRows: Number(r.successful_rows),
      failedRows: totalFailures,
      finished: ["completed", "completed_with_errors", "refused", "failed"].includes(r.status),
      errorSummary: String(r.error_summary ?? ""),
      failureReasons: failures.map((f) => ({ rowNumber: Number(f.row_number), reason: String(f.failure_reason ?? "failed") })),
      moreFailures: Math.max(0, totalFailures - failures.length),
      createdAt: String(r.created_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
  });
}
