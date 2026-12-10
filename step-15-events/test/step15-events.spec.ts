import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  EVENT_DESCRIPTORS,
  buildOrderCreatedEvent,
  buildThresholdEvent,
  decodeCursor,
  encodeCursor,
  hasCrossedThreshold,
  isEventName,
  monthOf,
  orderCreatedEventId,
} from "../src/events";
import { EventHub, canonicalJson, deriveSubscriptionId } from "../src/event-hub";
import {
  processEventMessage,
  type DeliveryDeps,
} from "../src/event-delivery";
import { isValidWebhookSecret, signWebhook, validateWebhookUrl } from "../src/webhook";
import { handleEventsRpc, isEventsMethod } from "../src/events-rpc";
import type { SubscriptionRecord } from "../src/event-hub";
import type { TenantContext } from "../src/tenant";

const tenant: TenantContext = {
  userId: "user-1",
  email: "u1@example.com",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
};

const OTHER_ORG_SUB: SubscriptionRecord = {
  id: "sub_other",
  userId: "user-other",
  name: "order.created",
  args: {},
  mode: "webhook",
  url: "https://hooks.example.com/other",
  secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  createdAt: "2026-12-09T00:00:00.000Z",
  expiresAt: null,
  lastDeliveryAt: null,
  lastError: null,
};

function webhookSecret(): string {
  const bytes = new Uint8Array(32).fill(7);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `whsec_${btoa(binary)}`;
}

describe("Step 15 event definitions", () => {
  it("advertises both events with poll and webhook delivery", () => {
    const names = EVENT_DESCRIPTORS.map((d) => d.name);
    expect(names).toEqual(["order.created", "sales.threshold_reached"]);
    for (const descriptor of EVENT_DESCRIPTORS) {
      expect(descriptor.delivery).toContain("poll");
      expect(descriptor.delivery).toContain("webhook");
      expect(descriptor.payloadSchema.type).toBe("object");
    }
  });

  it("recognises only the two defined event names", () => {
    expect(isEventName("order.created")).toBe(true);
    expect(isEventName("sales.threshold_reached")).toBe(true);
    expect(isEventName("order.deleted")).toBe(false);
    expect(isEventName(undefined)).toBe(false);
  });

  it("keeps order.created payload minimal (no email, address or payment data)", () => {
    const event = buildOrderCreatedEvent({
      orderId: "ord-1",
      orderNumber: "ORD-1",
      total: 120.5,
      customerName: "Ada",
      createdAt: "2026-12-09T10:00:00.000Z",
    });
    expect(event.eventId).toBe(orderCreatedEventId("ord-1"));
    expect(Object.keys(event.payload).sort()).toEqual(
      ["createdAt", "customerName", "orderId", "orderNumber", "total"].sort(),
    );
    expect(JSON.stringify(event.payload)).not.toMatch(/@|phone|address|card/i);
  });

  it("builds a stable threshold payload", () => {
    const event = buildThresholdEvent({
      orgId: "org-a",
      month: "2026-12",
      total: 1000,
      threshold: 900,
      currency: "USD",
      createdAt: "2026-12-09T10:00:00.000Z",
    });
    expect(event.eventId).toBe("evt_threshold_org-a_2026-12");
    expect(event.payload).toMatchObject({ month: "2026-12", total: 1000, threshold: 900, currency: "USD" });
  });

  it("applies the threshold rule only to a positive threshold", () => {
    expect(hasCrossedThreshold(100, 100)).toBe(true);
    expect(hasCrossedThreshold(99, 100)).toBe(false);
    expect(hasCrossedThreshold(1000, 0)).toBe(false);
    expect(hasCrossedThreshold(Number.NaN, 10)).toBe(false);
  });

  it("buckets a date into its UTC month", () => {
    expect(monthOf("2026-12-31T23:00:00.000Z")).toBe("2026-12");
    expect(monthOf("2026-01-01T00:00:00.000Z")).toBe("2026-01");
  });
});

describe("Step 15 cursor", () => {
  it("round-trips an opaque cursor", () => {
    const cursor = { t: "2026-12-09T10:00:00.000Z", i: "evt_order_ord-1" };
    const encoded = encodeCursor(cursor);
    expect(encoded).not.toContain("evt_order");
    expect(encoded).not.toContain("=");
    expect(decodeCursor(encoded)).toEqual(cursor);
  });

  it("rejects malformed cursors instead of throwing", () => {
    expect(decodeCursor("not-a-cursor")).toBeNull();
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor(123)).toBeNull();
  });
});

describe("Step 15 webhook destination safety", () => {
  it("accepts a normal https endpoint", () => {
    const result = validateWebhookUrl("https://hooks.example.com/events");
    expect(result.ok).toBe(true);
  });

  it("rejects http, localhost, internal hosts and IP literals", () => {
    const blocked = [
      "http://hooks.example.com/events",
      "https://localhost/events",
      "https://app.localhost/events",
      "https://service.internal/events",
      "https://127.0.0.1/events",
      "https://10.0.0.5/events",
      "https://192.168.1.10/events",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://[::1]/events",
      "https://hooks.example.com:8443/events",
      "https://user:pass@hooks.example.com/events",
      "https://intranet/events",
    ];
    for (const url of blocked) {
      expect(validateWebhookUrl(url).ok, url).toBe(false);
    }
  });

  it("validates Standard Webhooks secrets", () => {
    expect(isValidWebhookSecret(webhookSecret())).toBe(true);
    expect(isValidWebhookSecret("whsec_short")).toBe(false);
    expect(isValidWebhookSecret("not-a-secret")).toBe(false);
    expect(isValidWebhookSecret("whsec_!!!!")).toBe(false);
  });

  it("signs for replay protection with id, timestamp and body", async () => {
    const secret = webhookSecret();
    const a = await signWebhook(secret, "msg_1", 1000, '{"x":1}');
    const b = await signWebhook(secret, "msg_1", 1000, '{"x":1}');
    const c = await signWebhook(secret, "msg_1", 1001, '{"x":1}');
    const d = await signWebhook(secret, "msg_2", 1000, '{"x":1}');
    expect(a).toMatch(/^v1,/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });
});

describe("Step 15 subscription identity", () => {
  it("derives a deterministic id from principal, url, name and arguments", async () => {
    const a = await deriveSubscriptionId("user-1", "https://hooks.example.com/a", "order.created", {});
    const b = await deriveSubscriptionId("user-1", "https://hooks.example.com/a", "order.created", {});
    const otherUser = await deriveSubscriptionId("user-2", "https://hooks.example.com/a", "order.created", {});
    const otherUrl = await deriveSubscriptionId("user-1", "https://hooks.example.com/b", "order.created", {});
    expect(a).toBe(b);
    expect(a).not.toBe(otherUser);
    expect(a).not.toBe(otherUrl);
    expect(a).toMatch(/^sub_[0-9a-f]{24}$/);
  });

  it("compares argument objects by canonical JSON", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: 2 })).not.toBe(canonicalJson({ a: 3 }));
  });
});

describe("Step 15 event hub (Durable Object)", () => {
  function stubFor(orgId: string) {
    const id = env.EVENT_HUB.idFromName(`org:${orgId}:events`);
    return env.EVENT_HUB.get(id) as unknown as EventHub;
  }

  it("subscribe, list, and unsubscribe persist in DO storage", async () => {
    const hub = stubFor("org-hub-a");
    const now = "2026-12-09T10:00:00.000Z";
    const record = await hub.upsertSubscription({
      userId: "user-1",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/a",
      secret: webhookSecret(),
      expiresAt: null,
      nowIso: now,
    });
    expect(record.id).toMatch(/^sub_/);
    const listed = await hub.listForUser("user-1", now);
    expect(listed.map((s) => s.id)).toContain(record.id);

    const removed = await hub.removeSubscription({
      userId: "user-1",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/a",
    });
    expect(removed).toBe(true);
    expect(await hub.listForUser("user-1", now)).toHaveLength(0);
  });

  it("keeps companies isolated (separate objects, separate subscriptions)", async () => {
    const hubA = stubFor("org-hub-iso-a");
    const hubB = stubFor("org-hub-iso-b");
    const now = "2026-12-09T10:00:00.000Z";
    await hubA.upsertSubscription({
      userId: "user-a",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/a",
      secret: webhookSecret(),
      expiresAt: null,
      nowIso: now,
    });
    expect(await hubB.listForUser("user-a", now)).toHaveLength(0);
    expect(await hubB.subscribersForEvent("order.created", now)).toHaveLength(0);
  });

  it("does not let another user remove a subscription (ownership)", async () => {
    const hub = stubFor("org-hub-own");
    const now = "2026-12-09T10:00:00.000Z";
    await hub.upsertSubscription({
      userId: "owner",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/o",
      secret: webhookSecret(),
      expiresAt: null,
      nowIso: now,
    });
    const removed = await hub.removeSubscription({
      userId: "attacker",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/o",
    });
    expect(removed).toBe(false);
    expect(await hub.listForUser("owner", now)).toHaveLength(1);
  });

  it("purges expired subscriptions", async () => {
    const hub = stubFor("org-hub-exp");
    await hub.upsertSubscription({
      userId: "user-1",
      name: "order.created",
      args: {},
      url: "https://hooks.example.com/e",
      secret: webhookSecret(),
      expiresAt: "2026-12-09T09:00:00.000Z",
      nowIso: "2026-12-09T08:00:00.000Z",
    });
    const purged = await hub.purgeExpired("2026-12-09T10:00:00.000Z");
    expect(purged).toBe(1);
    expect(await hub.listForUser("user-1", "2026-12-09T10:00:00.000Z")).toHaveLength(0);
  });
});

function fakeDeps(overrides: Partial<DeliveryDeps> & { subscriber?: SubscriptionRecord } = {}) {
  const calls: string[] = [];
  const row = {
    event_id: "evt_order_ord-1",
    name: "order.created" as const,
    payload: {
      orderId: "ord-1",
      orderNumber: "ORD-1",
      total: 10,
      customerName: "Ada",
      createdAt: "2026-12-09T10:00:00.000Z",
    },
    created_at: "2026-12-09T10:00:00.000Z",
    delivery_state: "pending" as const,
    attempts: 0,
    last_error: "",
    lease_owner: null,
    lease_until: null,
  };
  const subscriber = overrides.subscriber ?? {
    ...OTHER_ORG_SUB,
    id: "sub_ok",
    userId: "user-1",
    url: "https://hooks.example.com/a",
  };
  const deps: DeliveryDeps = {
    resolveRouting: async () => ({ tier: "shared", databaseBinding: null }),
    isMember: async () => true,
    subscribers: async () => [subscriber],
    removeSubscription: async () => {
      calls.push("remove");
    },
    markDelivery: async (_org, _id, _at, error) => {
      calls.push(`mark:${error ?? "ok"}`);
    },
    deliver: async () => {
      calls.push("deliver");
      return { ok: true, status: 200, error: null };
    },
    load: async () => row,
    claim: async () => row,
    markDelivered: async () => {
      calls.push("delivered");
      return true;
    },
    markFailed: async () => {
      calls.push("failed");
      return true;
    },
    ...overrides,
  };
  return { deps, calls, row, subscriber };
}

describe("Step 15 delivery semantics", () => {
  it("delivers one webhook and marks the event delivered", async () => {
    const { deps, calls } = fakeDeps();
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1", requestId: "r" }, deps);
    expect(outcome).toBe("acked");
    expect(calls).toEqual(["deliver", "mark:ok", "delivered"]);
  });

  it("acks a duplicate delivery without sending again", async () => {
    const { deps, calls } = fakeDeps({ load: async () => ({ ...fakeDeps().row, delivery_state: "delivered" }) });
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("acked");
    expect(calls).toHaveLength(0);
  });

  it("skips a subscriber who was removed from the company and deletes the subscription", async () => {
    const { deps, calls } = fakeDeps({ isMember: async () => false });
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("acked");
    expect(calls).toContain("remove");
    expect(calls).not.toContain("deliver");
    expect(calls).toContain("delivered");
  });

  it("retries when a webhook fails and never marks the event delivered", async () => {
    const { deps, calls } = fakeDeps({
      deliver: async () => ({ ok: false, status: 500, error: "http_500" }),
    });
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("retry");
    expect(calls).toContain("failed");
    expect(calls).not.toContain("delivered");
  });

  it("returns retry when another worker holds the lease", async () => {
    const { deps, calls } = fakeDeps({ claim: async () => null });
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("retry");
    expect(calls).toHaveLength(0);
  });

  it("acks an event that does not exist (no cross-tenant probing)", async () => {
    const { deps, calls } = fakeDeps({ load: async () => null });
    const outcome = await processEventMessage({ v: 1, orgId: "org-b", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("acked");
    expect(calls).toHaveLength(0);
  });

  it("acks a malformed message", async () => {
    const { deps } = fakeDeps();
    expect(await processEventMessage({ nope: true }, deps)).toBe("acked");
  });

  it("does not overwrite a newer owner's delivery state", async () => {
    const { deps, calls } = fakeDeps({ markDelivered: async () => false });
    const outcome = await processEventMessage({ v: 1, orgId: "org-a", eventId: "evt_order_ord-1" }, deps);
    expect(outcome).toBe("retry");
    expect(calls).toContain("deliver");
  });
});

describe("Step 15 events JSON-RPC layer", () => {
  it("recognises the extension methods", () => {
    expect(isEventsMethod("events/list")).toBe(true);
    expect(isEventsMethod("events/poll")).toBe(true);
    expect(isEventsMethod("events/subscribe")).toBe(true);
    expect(isEventsMethod("events/unsubscribe")).toBe(true);
    expect(isEventsMethod("events/nope")).toBe(false);
    expect(isEventsMethod("tools/list")).toBe(false);
  });

  it("lists both event descriptors", async () => {
    const response = await handleEventsRpc({ jsonrpc: "2.0", id: 1, method: "events/list", params: {} }, tenant);
    const body = await response!.json() as any;
    expect(body.result.events).toHaveLength(2);
    expect(body.result.events[0].delivery).toContain("poll");
  });

  it("rejects an unknown event name on poll", async () => {
    const response = await handleEventsRpc(
      { jsonrpc: "2.0", id: 2, method: "events/poll", params: { name: "order.deleted", cursor: null } },
      tenant,
    );
    expect(response!.status).toBe(200);
    const body = await response!.json() as any;
    expect(body.error.code).toBe(-32023);
  });

  it("rejects an http webhook URL on subscribe", async () => {
    const response = await handleEventsRpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "events/subscribe",
        params: {
          name: "order.created",
          arguments: {},
          delivery: { mode: "webhook", url: "http://example.com/hook", secret: webhookSecret() },
          cursor: null,
        },
      },
      tenant,
    );
    const body = await response!.json() as any;
    expect(body.error.code).toBe(-32602);
  });

  it("rejects a non-whsec secret on subscribe", async () => {
    const response = await handleEventsRpc(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "events/subscribe",
        params: {
          name: "order.created",
          arguments: {},
          delivery: { mode: "webhook", url: "https://hooks.example.com/a", secret: "plain" },
          cursor: null,
        },
      },
      tenant,
    );
    const body = await response!.json() as any;
    expect(body.error.code).toBe(-32602);
  });
});
