import { DurableObject } from "cloudflare:workers";

/**
 * Step 15: webhook subscriptions for one company.
 *
 * The extension needs a company-wide fan-out: when an event fires, every
 * subscriber of that company must be found. A per-user object cannot be listed
 * without a directory, so subscriptions live in ONE Durable Object per company,
 * named `org:<orgId>:events`. Each record still carries its `userId`, so
 * delivery is per user and membership is re-checked before every send.
 *
 * Nothing here trusts client input for identity: the Worker derives the object
 * name from the verified tenant and passes the verified user id to each method.
 */

export type SubscriptionRecord = {
  id: string;
  userId: string;
  name: string;
  args: Record<string, unknown>;
  mode: "webhook";
  url: string;
  secret: string;
  createdAt: string;
  expiresAt: string | null;
  lastDeliveryAt: string | null;
  lastError: string | null;
};

const KEY = "subscriptions";

/** Stable JSON (sorted keys) so equal arguments always compare equal. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

/** Deterministic subscription id over (principal, url, name, arguments). */
export async function deriveSubscriptionId(
  userId: string,
  url: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const material = `${userId}\u0000${url}\u0000${name}\u0000${canonicalJson(args)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sub_${hex.slice(0, 24)}`;
}

function sameSubscription(a: SubscriptionRecord, b: { userId: string; url: string; name: string; args: Record<string, unknown> }): boolean {
  return (
    a.userId === b.userId &&
    a.url === b.url &&
    a.name === b.name &&
    canonicalJson(a.args) === canonicalJson(b.args)
  );
}

export type EventHubStub = {
  upsertSubscription(input: {
    userId: string;
    name: string;
    args: Record<string, unknown>;
    url: string;
    secret: string;
    expiresAt: string | null;
    nowIso: string;
  }): Promise<SubscriptionRecord>;
  removeSubscription(input: {
    userId: string;
    name: string;
    args: Record<string, unknown>;
    url: string;
  }): Promise<boolean>;
  listForUser(userId: string, nowIso: string): Promise<SubscriptionRecord[]>;
  subscribersForEvent(name: string, nowIso: string): Promise<SubscriptionRecord[]>;
  markDelivery(input: { id: string; at: string; error: string | null }): Promise<void>;
  purgeExpired(nowIso: string): Promise<number>;
};

export class EventHub extends DurableObject<Cloudflare.Env> {
  private async readAll(): Promise<SubscriptionRecord[]> {
    const raw = await this.ctx.storage.get<SubscriptionRecord[]>(KEY);
    return Array.isArray(raw) ? raw.filter((s) => s && typeof s.id === "string" && typeof s.url === "string") : [];
  }

  private async writeAll(records: SubscriptionRecord[]): Promise<void> {
    await this.ctx.storage.put(KEY, records);
  }

  /** Idempotent upsert: the same key refreshes the TTL and secret. */
  async upsertSubscription(input: {
    userId: string;
    name: string;
    args: Record<string, unknown>;
    url: string;
    secret: string;
    expiresAt: string | null;
    nowIso: string;
  }): Promise<SubscriptionRecord> {
    const records = await this.readAll();
    const id = await deriveSubscriptionId(input.userId, input.url, input.name, input.args);
    const existingIndex = records.findIndex((r) => sameSubscription(r, input));
    const next: SubscriptionRecord = {
      id,
      userId: input.userId,
      name: input.name,
      args: input.args,
      mode: "webhook",
      url: input.url,
      secret: input.secret,
      createdAt: existingIndex >= 0 ? records[existingIndex].createdAt : input.nowIso,
      expiresAt: input.expiresAt,
      lastDeliveryAt: existingIndex >= 0 ? records[existingIndex].lastDeliveryAt : null,
      lastError: null,
    };
    if (existingIndex >= 0) records[existingIndex] = next;
    else records.push(next);
    await this.writeAll(records);
    return next;
  }

  /** Remove only the caller's own subscription for the same key. */
  async removeSubscription(input: {
    userId: string;
    name: string;
    args: Record<string, unknown>;
    url: string;
  }): Promise<boolean> {
    const records = await this.readAll();
    const next = records.filter((r) => !sameSubscription(r, input));
    await this.writeAll(next);
    return next.length !== records.length;
  }

  /** All subscriptions for the calling user, expired ones purged. */
  async listForUser(userId: string, nowIso: string): Promise<SubscriptionRecord[]> {
    const now = Date.parse(nowIso);
    const records = (await this.readAll()).filter(
      (r) => r.userId === userId && (r.expiresAt === null || Date.parse(r.expiresAt) > now),
    );
    return records;
  }

  /** Subscriptions that match an event type, for fan-out during delivery. */
  async subscribersForEvent(name: string, nowIso: string): Promise<SubscriptionRecord[]> {
    const now = Date.parse(nowIso);
    return (await this.readAll()).filter(
      (r) => r.name === name && (r.expiresAt === null || Date.parse(r.expiresAt) > now),
    );
  }

  /** Record the outcome of one delivery attempt for one subscription. */
  async markDelivery(input: { id: string; at: string; error: string | null }): Promise<void> {
    const records = await this.readAll();
    let changed = false;
    for (const r of records) {
      if (r.id !== input.id) continue;
      r.lastDeliveryAt = input.error ? r.lastDeliveryAt : input.at;
      r.lastError = input.error;
      changed = true;
    }
    if (changed) await this.writeAll(records);
  }

  /** Purge expired records; called on subscribe so the object never grows forever. */
  async purgeExpired(nowIso: string): Promise<number> {
    const now = Date.parse(nowIso);
    const records = await this.readAll();
    const next = records.filter((r) => r.expiresAt === null || Date.parse(r.expiresAt) > now);
    if (next.length !== records.length) await this.writeAll(next);
    return records.length - next.length;
  }
}
