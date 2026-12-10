import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type TenantRef } from "./db";
import {
  buildEventQueueMessage,
  readEvents,
  type EventName,
  type EventQueueMessage,
  type OutboxRow,
} from "./events";
import type { EventHubStub, SubscriptionRecord } from "./event-hub";
import { deliverWebhook, newWebhookMessageId } from "./webhook";

/**
 * Step 15: reliable event delivery.
 *
 * The Worker never delivers inside the tool call that created the order. The
 * order commit writes the event to the outbox, and a Queue message carries only
 * (orgId, eventId). The consumer claims the row with a lease, fans out to the
 * company's subscribers, and marks the row delivered only on success.
 *
 * Concurrency rules:
 *   * a claim is a single conditional UPDATE, so two consumers cannot both win;
 *   * every later state change is guarded by `lease_owner`, so a stale worker
 *     cannot overwrite a newer worker's success;
 *   * a processed row is idempotent: the same event id is delivered at most
 *     once per subscription in a normal run, and duplicates stay harmless.
 */

export const eventMessageSchema = z.object({
  v: z.literal(1),
  orgId: z.string().min(1).max(120),
  eventId: z.string().min(1).max(200),
  requestId: z.string().max(120).optional().default(""),
});
export type EventMessage = z.infer<typeof eventMessageSchema>;

export type RoutingRef = { tier: TenantRef["tier"]; databaseBinding: string | null };

async function resolveRouting(orgId: string): Promise<RoutingRef> {
  const row = await env.DB.prepare("SELECT tier, database_binding FROM tenants WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: string; database_binding: string | null }>();
  return {
    tier: row?.tier === "dedicated" ? "dedicated" : "shared",
    databaseBinding: row?.database_binding ?? null,
  };
}

async function isMember(orgId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return Boolean(row);
}

function hubFor(orgId: string): EventHubStub {
  const id = env.EVENT_HUB.idFromName(`org:${orgId}:events`);
  return env.EVENT_HUB.get(id) as unknown as EventHubStub;
}

export async function loadOutboxEvent(tenant: TenantRef, eventId: string): Promise<OutboxRow | null> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<OutboxRow>(
      `SELECT event_id, name, payload, created_at, delivery_state, attempts, last_error, lease_owner, lease_until
       FROM outbox_events WHERE org_id = $1 AND event_id = $2 LIMIT 1`,
      [tenant.orgId, eventId],
    );
    return rows[0] ?? null;
  });
}

/**
 * Atomic lease claim. A row in `delivered` is never claimed again. An expired or
 * self-owned lease may be taken over, which recovers a crashed consumer.
 */
export async function claimOutboxEvent(
  tenant: TenantRef,
  eventId: string,
  owner: string,
  leaseMs = 60_000,
): Promise<OutboxRow | null> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<OutboxRow>(
      `UPDATE outbox_events
       SET delivery_state = 'claimed',
           lease_owner = $3,
           lease_until = now() + ($4::text || ' milliseconds')::interval,
           attempts = attempts + 1,
           updated_at = now()
       WHERE org_id = $1 AND event_id = $2
         AND delivery_state IN ('pending', 'failed', 'claimed')
         AND (lease_until IS NULL OR lease_until < now() OR lease_owner = $3)
       RETURNING event_id, name, payload, created_at, delivery_state, attempts, last_error, lease_owner, lease_until`,
      [tenant.orgId, eventId, owner, String(leaseMs)],
    );
    return rows[0] ?? null;
  });
}

/** Mark delivered only if this worker still owns the lease. */
export async function markEventDelivered(tenant: TenantRef, eventId: string, owner: string): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ event_id: string }>(
      `UPDATE outbox_events
       SET delivery_state = 'delivered', published_at = COALESCE(published_at, now()),
           last_error = '', lease_owner = NULL, lease_until = NULL, updated_at = now()
       WHERE org_id = $1 AND event_id = $2 AND lease_owner = $3 AND delivery_state = 'claimed'
       RETURNING event_id`,
      [tenant.orgId, eventId, owner],
    );
    return rows.length > 0;
  });
}

/** Release the lease and schedule a retry, but never over a newer owner's state. */
export async function markEventFailed(
  tenant: TenantRef,
  eventId: string,
  owner: string,
  error: string,
  retryDelayMs = 30_000,
): Promise<boolean> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<{ event_id: string }>(
      `UPDATE outbox_events
       SET delivery_state = 'failed',
           last_error = $4,
           lease_owner = NULL, lease_until = NULL,
           next_attempt_at = now() + ($5::text || ' milliseconds')::interval,
           updated_at = now()
       WHERE org_id = $1 AND event_id = $2 AND lease_owner = $3 AND delivery_state = 'claimed'
       RETURNING event_id`,
      [tenant.orgId, eventId, owner, error.slice(0, 500), String(retryDelayMs)],
    );
    return rows.length > 0;
  });
}

/** Event types a subscription wants. Both events currently take no arguments. */
export function subscriptionMatches(sub: Pick<SubscriptionRecord, "name">, eventName: string): boolean {
  return sub.name === eventName;
}

export type DeliveryDeps = {
  resolveRouting: (orgId: string) => Promise<RoutingRef>;
  isMember: (orgId: string, userId: string) => Promise<boolean>;
  subscribers: (orgId: string, name: string, nowIso: string) => Promise<SubscriptionRecord[]>;
  removeSubscription: (orgId: string, sub: SubscriptionRecord) => Promise<void>;
  markDelivery: (orgId: string, subId: string, at: string, error: string | null) => Promise<void>;
  deliver: (input: {
    url: string;
    secret: string;
    subscriptionId: string;
    webhookId: string;
    body: string;
  }) => Promise<{ ok: boolean; status: number; error: string | null }>;
  load: (tenant: TenantRef, eventId: string) => Promise<OutboxRow | null>;
  claim: (tenant: TenantRef, eventId: string, owner: string) => Promise<OutboxRow | null>;
  markDelivered: (tenant: TenantRef, eventId: string, owner: string) => Promise<boolean>;
  markFailed: (tenant: TenantRef, eventId: string, owner: string, error: string) => Promise<boolean>;
  log?: (message: string) => void;
};

export function productionDeliveryDeps(): DeliveryDeps {
  return {
    resolveRouting,
    isMember,
    subscribers: async (orgId, name, nowIso) => {
      const hub = hubFor(orgId);
      return await hub.subscribersForEvent(name, nowIso);
    },
    removeSubscription: async (orgId, sub) => {
      const hub = hubFor(orgId);
      await hub.removeSubscription({ userId: sub.userId, name: sub.name, args: sub.args, url: sub.url });
    },
    markDelivery: async (orgId, subId, at, error) => {
      const hub = hubFor(orgId);
      await hub.markDelivery({ id: subId, at, error });
    },
    deliver: (input) => deliverWebhook(input),
    load: loadOutboxEvent,
    claim: claimOutboxEvent,
    markDelivered: markEventDelivered,
    markFailed: markEventFailed,
  };
}

/**
 * Handle one Queue message. Returns `acked` when the event is settled (delivered,
 * already delivered, gone, or invalid) and `retry` when the attempt must repeat.
 */
export async function processEventMessage(
  raw: unknown,
  deps: DeliveryDeps = productionDeliveryDeps(),
): Promise<"acked" | "retry"> {
  const parsed = eventMessageSchema.safeParse(raw);
  if (!parsed.success) {
    deps.log?.(`Invalid event message (acked): ${parsed.error.issues.map((i) => i.path.join(".")).join(",")}`);
    return "acked";
  }
  const msg = parsed.data;
  const routing = await deps.resolveRouting(msg.orgId);
  const tenant: TenantRef = { orgId: msg.orgId, tier: routing.tier, databaseBinding: routing.databaseBinding };

  const existing = await deps.load(tenant, msg.eventId);
  if (!existing) {
    deps.log?.(`Event not found (acked): ${msg.eventId}`);
    return "acked";
  }
  if (existing.delivery_state === "delivered") return "acked";

  const owner = `deliverer-${crypto.randomUUID()}`;
  const claimed = await deps.claim(tenant, msg.eventId, owner);
  if (!claimed) {
    deps.log?.(`Event lease busy (retry): ${msg.eventId}`);
    return "retry";
  }

  const nowIso = new Date().toISOString();
  const body = JSON.stringify({
    eventId: claimed.event_id,
    name: claimed.name,
    timestamp: new Date(claimed.created_at).toISOString(),
    data: claimed.payload,
  });

  let failure: string | null = null;
  let subscribers: SubscriptionRecord[] = [];
  try {
    subscribers = (await deps.subscribers(msg.orgId, claimed.name, nowIso)).filter((s) =>
      subscriptionMatches(s, claimed.name),
    );
  } catch (error) {
    failure = `subscriber_lookup_failed:${error instanceof Error ? error.message : String(error)}`;
  }

  for (const sub of subscribers) {
    if (failure) break;
    // Authority at run time: the subscriber may have been removed since subscribing.
    const stillMember = await deps.isMember(msg.orgId, sub.userId).catch(() => false);
    if (!stillMember) {
      await deps.removeSubscription(msg.orgId, sub).catch(() => {});
      continue;
    }
    const result = await deps.deliver({
      url: sub.url,
      secret: sub.secret,
      subscriptionId: sub.id,
      webhookId: newWebhookMessageId(),
      body,
    });
    if (!result.ok) {
      failure = `webhook_failed:${result.error ?? `status_${result.status}`}`;
      await deps.markDelivery(msg.orgId, sub.id, nowIso, failure).catch(() => {});
      break;
    }
    await deps.markDelivery(msg.orgId, sub.id, nowIso, null).catch(() => {});
  }

  if (failure) {
    await deps.markFailed(tenant, msg.eventId, owner, failure);
    return "retry";
  }
  const marked = await deps.markDelivered(tenant, msg.eventId, owner);
  if (!marked) return "retry";
  return "acked";
}

export type ReconcileResult = {
  scanned: number;
  republished: number;
  delivered_inline: number;
  note: string;
};

/** Find events whose publish or delivery did not finish and publish them again. */
export async function reconcilePendingEvents(
  tenant: TenantRef,
  opts: { limit?: number; publish?: (msg: EventQueueMessage) => Promise<void> } = {},
): Promise<ReconcileResult> {
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);
  const rows = await forTenant(tenant, async (sql) =>
    sql<{ event_id: string }>(
      `SELECT event_id FROM outbox_events
       WHERE org_id = $1 AND delivery_state IN ('pending', 'failed')
         AND next_attempt_at <= now()
       ORDER BY created_at ASC
       LIMIT $2`,
      [tenant.orgId, limit],
    ),
  );
  const queue = (env as unknown as { EVENT_DELIVERY?: { send: (m: unknown) => Promise<void> } }).EVENT_DELIVERY;
  const publish =
    opts.publish ??
    (queue
      ? (msg: EventQueueMessage) => queue.send(msg)
      : async () => {
          throw new Error("EVENT_DELIVERY queue binding is not configured.");
        });

  let republished = 0;
  let inline = 0;
  for (const row of rows) {
    try {
      await publish(buildEventQueueMessage(tenant.orgId, row.event_id, "reconciler"));
      republished += 1;
    } catch (_error) {
      // No queue available: deliver inline so a committed event is never lost.
      const outcome = await processEventMessage(
        { v: 1, orgId: tenant.orgId, eventId: row.event_id, requestId: "reconciler" },
        productionDeliveryDeps(),
      );
      if (outcome === "acked") inline += 1;
    }
  }
  return {
    scanned: rows.length,
    republished,
    delivered_inline: inline,
    note: rows.length === 0 ? "No unpublished events." : `Recovered ${republished + inline} event(s).`,
  };
}

/** Poll handler used by the JSON-RPC layer. */
export async function pollEvents(
  tenant: TenantRef,
  input: { name?: EventName; cursor?: { t: string; i: string } | null; limit?: number },
): Promise<{ events: OutboxRow[]; head: { t: string; i: string } | null; hasMore: boolean }> {
  return readEvents(tenant, { name: input.name, cursor: input.cursor, limit: input.limit });
}
