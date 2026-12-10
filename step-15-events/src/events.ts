import { env } from "cloudflare:workers";
import { forTenant, type TenantRef } from "./db";

/**
 * Step 15: MCP Events (`io.modelcontextprotocol/events`).
 *
 * The extension lets a server tell a client that something happened in the
 * business. This file holds the parts that do not need a Worker: the event
 * descriptors, the payload builders, the opaque cursor, and the threshold rule.
 * Everything here is pure or a single tenant-scoped query so it can be tested.
 *
 * Design rules kept from the bootcamp:
 *   * an event carries IDs and small facts, never a full record or personal data;
 *   * the company comes from the verified tenant context, never from input;
 *   * every event has a stable ID, so duplicate delivery is harmless.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

export const ORDER_CREATED = "order.created";
export const SALES_THRESHOLD_REACHED = "sales.threshold_reached";
export type EventName = typeof ORDER_CREATED | typeof SALES_THRESHOLD_REACHED;

/** Delivery modes this server advertises. Push is not advertised (see NOTES.md). */
export const SUPPORTED_DELIVERY = ["poll", "webhook"] as const;
export type DeliveryMode = (typeof SUPPORTED_DELIVERY)[number];

export type OrderCreatedData = {
  orderId: string;
  orderNumber: string;
  total: number;
  customerName: string;
  createdAt: string;
};

export type SalesThresholdReachedData = {
  month: string;
  total: number;
  threshold: number;
  currency: string;
  createdAt: string;
};

export type EventData = OrderCreatedData | SalesThresholdReachedData;

/** An occurrence, exactly as the extension defines it (poll has no per-event cursor). */
export type EventOccurrence = {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string | null;
};

const objectSchema = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  additionalProperties: false,
});

/**
 * `events/list` descriptors. Schemas evolve additively only, so the field names
 * here are part of the public contract for this event name.
 */
export const EVENT_DESCRIPTORS = [
  {
    name: ORDER_CREATED,
    description:
      "Fires when a new order is created for the signed-in company. Carries the order id, number, total and customer name, never full customer data.",
    delivery: [...SUPPORTED_DELIVERY],
    inputSchema: objectSchema({}),
    payloadSchema: objectSchema({
      orderId: { type: "string", description: "Order id inside the company." },
      orderNumber: { type: "string", description: "Human order number." },
      total: { type: "number", description: "Order total in company currency." },
      customerName: { type: "string", description: "Customer display name only." },
      createdAt: { type: "string", format: "date-time", description: "When the order was committed." },
    }),
  },
  {
    name: SALES_THRESHOLD_REACHED,
    description:
      "Fires once per company and month when monthly sales cross the configured threshold.",
    delivery: [...SUPPORTED_DELIVERY],
    inputSchema: objectSchema({}),
    payloadSchema: objectSchema({
      month: { type: "string", description: "Month in YYYY-MM form." },
      total: { type: "number", description: "Month-to-date sales total when the threshold was crossed." },
      threshold: { type: "number", description: "Configured threshold." },
      currency: { type: "string", description: "Company currency code." },
      createdAt: { type: "string", format: "date-time", description: "When the crossing was recorded." },
    }),
  },
] as const;

export function isEventName(value: unknown): value is EventName {
  return value === ORDER_CREATED || value === SALES_THRESHOLD_REACHED;
}

/** Stable event id: same order (or same company-month) always yields the same id. */
export function orderCreatedEventId(orderId: string): string {
  return `evt_order_${orderId}`;
}

export function thresholdEventId(orgId: string, month: string): string {
  return `evt_threshold_${orgId}_${month}`;
}

export function buildOrderCreatedEvent(input: {
  orderId: string;
  orderNumber: string;
  total: number;
  customerName: string;
  createdAt: string;
}): { eventId: string; name: EventName; payload: OrderCreatedData } {
  return {
    eventId: orderCreatedEventId(input.orderId),
    name: ORDER_CREATED,
    payload: {
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      total: Number(input.total),
      // Name only. No email, phone, address or payment data.
      customerName: (input.customerName ?? "").slice(0, 120),
      createdAt: input.createdAt,
    },
  };
}

export function buildThresholdEvent(input: {
  orgId: string;
  month: string;
  total: number;
  threshold: number;
  currency: string;
  createdAt: string;
}): { eventId: string; name: EventName; payload: SalesThresholdReachedData } {
  return {
    eventId: thresholdEventId(input.orgId, input.month),
    name: SALES_THRESHOLD_REACHED,
    payload: {
      month: input.month,
      total: Number(input.total),
      threshold: Number(input.threshold),
      currency: (input.currency || "USD").slice(0, 8),
      createdAt: input.createdAt,
    },
  };
}

/** Pure rule: a crossing happens only when a positive threshold is met or passed. */
export function hasCrossedThreshold(total: number, threshold: number): boolean {
  return Number.isFinite(total) && Number.isFinite(threshold) && threshold > 0 && total >= threshold;
}

/** Month bucket used by the threshold state, always YYYY-MM in UTC. */
export function monthOf(dateIso: string): string {
  const date = new Date(dateIso);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid date for month bucket.");
  return date.toISOString().slice(0, 7);
}

/**
 * Opaque cursor: base64url of `{t, i}` (created_at, event_id). Clients must
 * treat it as opaque; the server can change it as long as it round-trips.
 */
export type Cursor = { t: string; i: string };

export function encodeCursor(cursor: Cursor): string {
  const json = JSON.stringify({ t: cursor.t, i: cursor.i });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const parsed = JSON.parse(json) as { t?: unknown; i?: unknown };
    if (typeof parsed.t !== "string" || typeof parsed.i !== "string") return null;
    if (Number.isNaN(new Date(parsed.t).getTime())) return null;
    return { t: parsed.t, i: parsed.i };
  } catch {
    return null;
  }
}

export type OutboxRow = {
  event_id: string;
  name: EventName;
  payload: EventData;
  created_at: string;
  delivery_state: "pending" | "claimed" | "delivered" | "failed";
  attempts: number;
  last_error: string;
  lease_owner: string | null;
  lease_until: string | null;
};

function toOccurrence(row: OutboxRow): EventOccurrence {
  return {
    eventId: row.event_id,
    name: row.name,
    timestamp: new Date(row.created_at).toISOString(),
    data: row.payload as unknown as Record<string, unknown>,
  };
}

/**
 * Poll / list-recent query. Rows are ordered by (created_at, event_id), which is
 * also the cursor the client resumes from. `cursor` null means "start from now":
 * the returned cursor is the current head, so only newer events come next.
 */
export async function readEvents(
  tenant: TenantRef,
  opts: { name?: EventName; cursor?: Cursor | null; limit?: number; since?: string | null },
): Promise<{ events: OutboxRow[]; head: Cursor | null; hasMore: boolean }> {
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 50);
  return forTenant(tenant, async (sql) => {
    const params: unknown[] = [tenant.orgId];
    const where: string[] = ["org_id = $1"];
    if (opts.name) {
      params.push(opts.name);
      where.push(`name = $${params.length}`);
    }
    if (opts.cursor) {
      params.push(opts.cursor.t, opts.cursor.i);
      where.push(`(created_at, event_id) > ($${params.length - 1}::timestamptz, $${params.length})`);
    }
    if (opts.since) {
      params.push(opts.since);
      where.push(`created_at >= $${params.length}::timestamptz`);
    }
    params.push(limit + 1);
    const rows = await sql<OutboxRow>(
      `SELECT event_id, name, payload,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USZ') AS created_at,
              delivery_state, attempts, last_error, lease_owner, lease_until
       FROM outbox_events
       WHERE ${where.join(" AND ")}
       ORDER BY created_at ASC, event_id ASC
       LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    // Keep microsecond precision: a millisecond-truncated cursor re-reads events
    // that share the same millisecond.
    const head: Cursor | null = last ? { t: last.created_at, i: last.event_id } : opts.cursor ?? null;
    return { events: page, head: head ?? null, hasMore };
  });
}

/** The current head position, used when a client starts with a null cursor. */
export async function latestCursor(tenant: TenantRef): Promise<Cursor | null> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ event_id: string; created_at: string }>(
      `SELECT event_id,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USZ') AS created_at
       FROM outbox_events WHERE org_id = $1
       ORDER BY created_at DESC, event_id DESC LIMIT 1`,
      [tenant.orgId],
    );
    const row = rows[0];
    return row ? { t: row.created_at, i: row.event_id } : null;
  });
}

/** Newest-first read used by the `list_recent_events` fallback tool. */
export async function listRecentEvents(
  tenant: TenantRef,
  opts: { name?: EventName; limit?: number; since?: string | null; before?: string | null },
): Promise<{ events: EventOccurrence[]; nextBefore: string | null }> {
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 50);
  return forTenant(tenant, async (sql) => {
    const params: unknown[] = [tenant.orgId];
    const where: string[] = ["org_id = $1"];
    if (opts.name) {
      params.push(opts.name);
      where.push(`name = $${params.length}`);
    }
    if (opts.since) {
      params.push(opts.since);
      where.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (opts.before) {
      params.push(opts.before);
      where.push(`created_at < $${params.length}::timestamptz`);
    }
    params.push(limit + 1);
    const rows = await sql<OutboxRow>(
      `SELECT event_id, name, payload, created_at, delivery_state, attempts, last_error, lease_owner, lease_until
       FROM outbox_events
       WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC, event_id DESC
       LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      events: page.map(toOccurrence),
      nextBefore: hasMore && last ? new Date(last.created_at).toISOString() : null,
    };
  });
}

/**
 * Insert an event into the outbox. Called INSIDE the business transaction, so a
 * rollback removes the event with the change. `ON CONFLICT DO NOTHING` keeps
 * retries idempotent for the same stable event id.
 */
export async function insertOutboxEventTx(
  sql: <R = Record<string, unknown>>(text: string, params?: readonly unknown[]) => Promise<R[]>,
  orgId: string,
  event: { eventId: string; name: EventName; payload: EventData },
  actorUserId: string,
): Promise<boolean> {
  const rows = await sql<{ event_id: string }>(
    `INSERT INTO outbox_events (org_id, event_id, name, payload, actor_user_id)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (org_id, event_id) DO NOTHING
     RETURNING event_id`,
    [orgId, event.eventId, event.name, JSON.stringify(event.payload), actorUserId],
  );
  return rows.length > 0;
}

/** Queue message for the delivery Worker. Small and idempotent. */
export type EventQueueMessage = {
  v: 1;
  orgId: string;
  eventId: string;
  requestId: string;
};

export function buildEventQueueMessage(orgId: string, eventId: string, requestId: string): EventQueueMessage {
  return { v: 1, orgId, eventId, requestId };
}

/** Publish one outbox event to the delivery Queue. Never throws to the caller. */
export async function publishEvent(eventId: string, orgId: string, requestId = ""): Promise<boolean> {
  const queue = (env as unknown as { EVENT_DELIVERY?: { send: (message: unknown) => Promise<void> } }).EVENT_DELIVERY;
  if (!queue) return false;
  try {
    await queue.send(buildEventQueueMessage(orgId, eventId, requestId));
    return true;
  } catch (error) {
    // The row stays pending; the scheduled reconciler republishes it.
    console.error("[learn-mcp-step-15] event publish failed", {
      orgId,
      eventId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
