import { env } from "cloudflare:workers";
import type { TenantContext } from "./tenant";
import {
  EVENT_DESCRIPTORS,
  decodeCursor,
  encodeCursor,
  isEventName,
  latestCursor,
  readEvents,
  type EventName,
} from "./events";
import type { EventHubStub } from "./event-hub";
import { isValidWebhookSecret, validateWebhookUrl } from "./webhook";

/**
 * Step 15: the `events/*` JSON-RPC methods of the Events extension.
 *
 * The installed MCP SDK (2.4.0) has no typed Events runtime, so the Worker
 * answers these methods at the JSON-RPC layer, next to the Step 14 Tasks
 * methods. The shapes follow the ext-events beta specification exactly.
 */

export type RpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const NEXT_POLL_MS = 15_000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

function result(id: RpcRequest["id"], payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result: payload }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function error(id: RpcRequest["id"], code: number, message: string, data?: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function hubFor(orgId: string): EventHubStub {
  const id = env.EVENT_HUB.idFromName(`org:${orgId}:events`);
  return env.EVENT_HUB.get(id) as unknown as EventHubStub;
}

function readArguments(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  // Both event types take no arguments today; unknown keys are rejected.
  return raw as Record<string, unknown>;
}

function hasUnknownArguments(args: Record<string, unknown>): boolean {
  return Object.keys(args).length > 0;
}

function toOccurrence(row: { event_id: string; name: EventName; payload: unknown; created_at: string }) {
  return {
    eventId: row.event_id,
    name: row.name,
    timestamp: new Date(row.created_at).toISOString(),
    data: row.payload,
  };
}

/** True when the request is an Events extension method. */
export function isEventsMethod(method: string | undefined): boolean {
  return (
    method === "events/list" ||
    method === "events/poll" ||
    method === "events/subscribe" ||
    method === "events/unsubscribe"
  );
}

export async function handleEventsRpc(rpc: RpcRequest, tenant: TenantContext): Promise<Response | null> {
  if (!rpc.method || !isEventsMethod(rpc.method)) return null;
  const params = rpc.params ?? {};

  if (rpc.method === "events/list") {
    return result(rpc.id, { resultType: "complete", events: EVENT_DESCRIPTORS });
  }

  if (rpc.method === "events/poll") {
    const name = params.name;
    if (!isEventName(name)) {
      return error(rpc.id, -32023, "NotFound", { kind: "event" });
    }
    const args = readArguments(params.arguments);
    if (hasUnknownArguments(args)) return error(rpc.id, -32602, `InvalidParams`);
    const maxEvents = typeof params.maxEvents === "number" ? params.maxEvents : undefined;
    const cursor = decodeCursor(params.cursor);
    const truncated = params.cursor != null && cursor === null;

    // A null (or unusable) cursor means "start from now": return the head and
    // no events, so a client never receives the whole history on first poll.
    if (!cursor) {
      const head = await latestCursor(tenant);
      return result(rpc.id, {
        resultType: "complete",
        events: [],
        cursor: head ? encodeCursor(head) : null,
        truncated,
        hasMore: false,
        nextPollMs: NEXT_POLL_MS,
      });
    }

    const page = await readEvents(tenant, { name, cursor, limit: maxEvents });
    const events = page.events.slice(0, maxEvents ?? page.events.length).map(toOccurrence);
    return result(rpc.id, {
      resultType: "complete",
      events,
      cursor: page.head ? encodeCursor(page.head) : encodeCursor(cursor),
      truncated: false,
      hasMore: page.hasMore,
      nextPollMs: NEXT_POLL_MS,
    });
  }

  if (rpc.method === "events/subscribe") {
    const name = params.name;
    if (!isEventName(name)) return error(rpc.id, -32023, "NotFound", { kind: "event" });
    const args = readArguments(params.arguments);
    if (hasUnknownArguments(args)) return error(rpc.id, -32602, "InvalidParams");

    const delivery = params.delivery as { mode?: unknown; url?: unknown; secret?: unknown } | undefined;
    if (!delivery || delivery.mode !== "webhook") {
      return error(rpc.id, -32602, "InvalidParams");
    }
    const urlCheck = validateWebhookUrl(delivery.url);
    if (!urlCheck.ok) return error(rpc.id, -32602, `InvalidParams: ${urlCheck.reason}`);
    if (!isValidWebhookSecret(delivery.secret)) {
      return error(rpc.id, -32602, "InvalidParams: delivery.secret must be a whsec_ value");
    }

    const requestedTtl = typeof params.ttlMs === "number" ? params.ttlMs : DEFAULT_TTL_MS;
    const ttl = Math.min(Math.max(60_000, requestedTtl), MAX_TTL_MS);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresAt = new Date(now + ttl).toISOString();

    const hub = hubFor(tenant.orgId);
    await hub.purgeExpired(nowIso).catch(() => 0);
    const record = await hub.upsertSubscription({
      userId: tenant.userId,
      name,
      args,
      url: urlCheck.url.toString(),
      secret: String(delivery.secret),
      expiresAt,
      nowIso,
    });

    const clientCursor = decodeCursor(params.cursor);
    const head = clientCursor ?? (await latestCursor(tenant));
    const truncated = params.cursor != null && clientCursor === null;
    return result(rpc.id, {
      resultType: "complete",
      id: record.id,
      refreshBefore: expiresAt,
      cursor: head ? encodeCursor(head) : null,
      truncated,
    });
  }

  // events/unsubscribe
  const name = params.name;
  if (!isEventName(name)) return error(rpc.id, -32023, "NotFound", { kind: "event" });
  const args = readArguments(params.arguments);
  const delivery = params.delivery as { url?: unknown } | undefined;
  const urlCheck = validateWebhookUrl(delivery?.url);
  if (!urlCheck.ok) return error(rpc.id, -32602, "InvalidParams");

  const hub = hubFor(tenant.orgId);
  const removed = await hub.removeSubscription({
    userId: tenant.userId,
    name,
    args,
    url: urlCheck.url.toString(),
  });
  if (!removed) return error(rpc.id, -32023, "NotFound", { kind: "subscription" });
  return result(rpc.id, { resultType: "complete" });
}
