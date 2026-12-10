import { DurableObject } from "cloudflare:workers";

export type DraftItem = { product_id: string; quantity: number };

export type DraftOrder = {
  draftId: string;
  orderNumber: string | null;
  customerId: string | null;
  orderDate: string | null;
  orderStatus: "paid" | "shipped" | "delivered";
  items: DraftItem[];
  createdAt: string;
  updatedAt: string;
};

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
};

export type SubmitReservation =
  | { status: "already_submitted"; draftId: string; order: Record<string, unknown> }
  | { status: "empty" }
  | { status: "reserved"; draftId: string; draft: DraftOrder; orderId: string };

const DRAFT_KEY = "draft";
const WRITE_TIMESTAMPS_KEY = "write_timestamps_ms";
const READ_TIMESTAMPS_KEY = "read_timestamps_ms";
const PENDING_SUBMIT_KEY = "pending_submission";
const LAST_SUBMITTED_KEY = "last_submitted";

const WRITE_LIMIT = 20;
// Reads are cheaper than writes but still bounded per user (abuse/cost protection).
const READ_LIMIT = 120;
const WINDOW_MS = 60_000;
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

type PendingSubmission = {
  draftId: string;
  orderId: string;
  startedAt: string;
};

type LastSubmitted = {
  draftId: string;
  orderId: string;
  order: Record<string, unknown>;
  submittedAt: string;
};

function nowIso(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString();
}

function emptyDraft(nowMs = Date.now()): DraftOrder {
  const ts = nowIso(nowMs);
  return {
    draftId: crypto.randomUUID(),
    orderNumber: null,
    customerId: null,
    orderDate: null,
    orderStatus: "paid",
    items: [],
    createdAt: ts,
    updatedAt: ts,
  };
}

function normalizeDraft(raw: unknown): DraftOrder | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<DraftOrder>;
  if (typeof d.draftId !== "string" || !d.draftId) return null;
  if (!Array.isArray(d.items)) return null;
  const items: DraftItem[] = [];
  for (const it of d.items) {
    if (!it || typeof it !== "object") return null;
    const r = it as Record<string, unknown>;
    if (typeof r.product_id !== "string" || typeof r.quantity !== "number") return null;
    items.push({ product_id: r.product_id, quantity: r.quantity });
  }
  const status = d.orderStatus;
  const orderStatus = status === "paid" || status === "shipped" || status === "delivered" ? status : "paid";
  return {
    draftId: d.draftId,
    orderNumber: typeof d.orderNumber === "string" ? d.orderNumber : null,
    customerId: typeof d.customerId === "string" ? d.customerId : null,
    orderDate: typeof d.orderDate === "string" ? d.orderDate : null,
    orderStatus,
    items,
    createdAt: typeof d.createdAt === "string" ? d.createdAt : nowIso(),
    updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : nowIso(),
  };
}

export class UserState extends DurableObject<Cloudflare.Env> {
  private async getDraft(): Promise<DraftOrder | null> {
    const raw = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    return normalizeDraft(raw);
  }

  private async putDraft(draft: DraftOrder): Promise<void> {
    await this.ctx.storage.put(DRAFT_KEY, draft);
    await this.ctx.storage.setAlarm(new Date(Date.parse(draft.updatedAt) + DRAFT_TTL_MS).getTime());
  }

  private async clearDraftStorage(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.delete(PENDING_SUBMIT_KEY);
    // Keep last_submitted record briefly? No need; keep small. Remove alarm when no draft.
    await this.ctx.storage.deleteAlarm();
  }

  async viewDraft(): Promise<{ draft: DraftOrder | null; empty: boolean }> {
    const draft = await this.getDraft();
    if (!draft || draft.items.length === 0 && !draft.customerId && !draft.orderNumber) {
      // Treat an untouched empty shell as empty; but preserve if it has metadata? Keep simple.
      if (!draft) return { draft: null, empty: true };
      if (draft.items.length === 0) return { draft, empty: true };
    }
    return { draft, empty: !draft || draft.items.length === 0 };
  }

  async getDraftOrCreate(): Promise<DraftOrder> {
    const existing = await this.getDraft();
    if (existing) return existing;
    const draft = emptyDraft();
    await this.putDraft(draft);
    return draft;
  }

  async addDraftItem(input: {
    product_id: string;
    quantity: number;
    orderNumber?: string;
    customerId?: string;
    orderDate?: string;
    orderStatus?: "paid" | "shipped" | "delivered";
  }): Promise<DraftOrder> {
    const nowMs = Date.now();
    const draft = (await this.getDraft()) ?? emptyDraft(nowMs);
    // If previous draft was fully submitted and cleared, start fresh. (cleared already)
    const items = draft.items.slice();
    const existing = items.find((i) => i.product_id === input.product_id);
    if (existing) {
      existing.quantity += input.quantity;
    } else {
      items.push({ product_id: input.product_id, quantity: input.quantity });
    }
    const next: DraftOrder = {
      ...draft,
      orderNumber: input.orderNumber ?? draft.orderNumber,
      customerId: input.customerId ?? draft.customerId,
      orderDate: input.orderDate ?? draft.orderDate,
      orderStatus: input.orderStatus ?? draft.orderStatus,
      items,
      updatedAt: nowIso(nowMs),
    };
    // Draft cannot exceed 20 items total lines / business constraint mirrored.
    if (next.items.length > 20) {
      throw new Error("Draft cannot contain more than 20 distinct items.");
    }
    const totalQty = next.items.reduce((s, i) => s + i.quantity, 0);
    if (totalQty > 10000) {
      throw new Error("Draft total quantity is too large.");
    }
    await this.putDraft(next);
    return next;
  }

  async clearDraft(): Promise<{ cleared: boolean; draftId: string | null }> {
    const existing = await this.getDraft();
    await this.clearDraftStorage();
    return { cleared: true, draftId: existing?.draftId ?? null };
  }

  async checkAndConsumeWrite(nowMs = Date.now()): Promise<RateLimitResult> {
    return await this.consume(WRITE_TIMESTAMPS_KEY, WRITE_LIMIT, nowMs);
  }

  /** Per-user read budget (separate counter from writes). */
  async checkAndConsumeRead(nowMs = Date.now()): Promise<RateLimitResult> {
    return await this.consume(READ_TIMESTAMPS_KEY, READ_LIMIT, nowMs);
  }

  private async consume(key: string, limit: number, nowMs: number): Promise<RateLimitResult> {
    // Atomic within single-threaded DO. Use transaction for storage consistency.
    return await this.ctx.storage.transaction(async (txn) => {
      const raw = (await txn.get<number[]>(key)) ?? [];
      const timestamps = Array.isArray(raw) ? raw.filter((n) => typeof n === "number" && Number.isFinite(n)) : [];
      const cutoff = nowMs - WINDOW_MS;
      const recent = timestamps.filter((t) => t > cutoff).sort((a, b) => a - b);
      if (recent.length >= limit) {
        const oldest = recent[0];
        const resetAtMs = oldest + WINDOW_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
        return {
          allowed: false,
          limit,
          remaining: 0,
          retryAfterSeconds,
          resetAt: new Date(resetAtMs).toISOString(),
        };
      }
      recent.push(nowMs);
      await txn.put(key, recent);
      const oldest = recent[0];
      const resetAtMs = oldest + WINDOW_MS;
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - recent.length),
        retryAfterSeconds: 0,
        resetAt: new Date(resetAtMs).toISOString(),
      };
    });
  }

  async getRateLimitStatus(nowMs = Date.now()): Promise<RateLimitResult> {
    const raw = (await this.ctx.storage.get<number[]>(WRITE_TIMESTAMPS_KEY)) ?? [];
    const timestamps = Array.isArray(raw) ? raw.filter((n) => typeof n === "number" && Number.isFinite(n)) : [];
    const cutoff = nowMs - WINDOW_MS;
    const recent = timestamps.filter((t) => t > cutoff).sort((a, b) => a - b);
    if (recent.length >= WRITE_LIMIT) {
      const oldest = recent[0];
      const resetAtMs = oldest + WINDOW_MS;
      return {
        allowed: false,
        limit: WRITE_LIMIT,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }
    const oldest = recent[0];
    const resetAtMs = oldest ? oldest + WINDOW_MS : nowMs + WINDOW_MS;
    return {
      allowed: true,
      limit: WRITE_LIMIT,
      remaining: Math.max(0, WRITE_LIMIT - recent.length),
      retryAfterSeconds: 0,
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  /**
   * Reserve draft submission. Idempotent for the same draftId.
   * - If the same draft was already submitted successfully, returns the stored order.
   * - If a submission is pending for the same draft, returns the same reservation (same orderId).
   * - If there is no draft/items, returns empty.
   */
  async reserveSubmit(input: {
    orderNumber: string;
    customerId: string;
    orderDate?: string | null;
    orderStatus?: "paid" | "shipped" | "delivered";
  }): Promise<SubmitReservation> {
    return await this.ctx.storage.transaction(async (txn) => {
      const rawDraft = await txn.get<DraftOrder>(DRAFT_KEY);
      const draft = normalizeDraft(rawDraft);
      if (!draft || draft.items.length === 0) {
        return { status: "empty" } as const;
      }

      const last = await txn.get<LastSubmitted>(LAST_SUBMITTED_KEY);
      if (last && last.draftId === draft.draftId && last.order) {
        return { status: "already_submitted", draftId: draft.draftId, order: last.order } as const;
      }

      const pending = await txn.get<PendingSubmission>(PENDING_SUBMIT_KEY);
      if (pending && pending.draftId === draft.draftId && pending.orderId) {
        // Retry after lost response / partial failure. Reuse same orderId for idempotency.
        const updated: DraftOrder = {
          ...draft,
          orderNumber: input.orderNumber,
          customerId: input.customerId,
          orderDate: input.orderDate ?? draft.orderDate,
          orderStatus: input.orderStatus ?? draft.orderStatus,
          updatedAt: nowIso(),
        };
        await txn.put(DRAFT_KEY, updated);
        await this.ctx.storage.setAlarm(Date.parse(updated.updatedAt) + DRAFT_TTL_MS);
        return { status: "reserved", draftId: draft.draftId, draft: updated, orderId: pending.orderId } as const;
      }

      // New submission attempt for this draft.
      const orderId = `ord-${draft.draftId}`;
      const updated: DraftOrder = {
        ...draft,
        orderNumber: input.orderNumber,
        customerId: input.customerId,
        orderDate: input.orderDate ?? draft.orderDate,
        orderStatus: input.orderStatus ?? draft.orderStatus,
        updatedAt: nowIso(),
      };
      const pendingNext: PendingSubmission = { draftId: draft.draftId, orderId, startedAt: nowIso() };
      await txn.put(DRAFT_KEY, updated);
      await txn.put(PENDING_SUBMIT_KEY, pendingNext);
      await this.ctx.storage.setAlarm(Date.parse(updated.updatedAt) + DRAFT_TTL_MS);
      return { status: "reserved", draftId: draft.draftId, draft: updated, orderId } as const;
    });
  }

  async completeSubmit(draftId: string, order: Record<string, unknown>): Promise<{ cleared: boolean }> {
    return await this.ctx.storage.transaction(async (txn) => {
      const pending = await txn.get<PendingSubmission>(PENDING_SUBMIT_KEY);
      const draft = normalizeDraft(await txn.get<DraftOrder>(DRAFT_KEY));
      if (!pending || pending.draftId !== draftId) {
        // Stale/duplicate completion; do not clear an unrelated new draft.
        return { cleared: false };
      }
      const record: LastSubmitted = {
        draftId,
        orderId: pending.orderId,
        order,
        submittedAt: nowIso(),
      };
      await txn.put(LAST_SUBMITTED_KEY, record);
      // Clear draft only after successful order persistence.
      await txn.delete(DRAFT_KEY);
      await txn.delete(PENDING_SUBMIT_KEY);
      await this.ctx.storage.deleteAlarm();
      // Also remove last_submitted marker once cleared? Keep none; leaving record harmless but not needed.
      // Better to delete to keep storage minimal.
      await txn.delete(LAST_SUBMITTED_KEY);
      // Avoid unused var warning in some TS configs.
      void draft;
      return { cleared: true };
    });
  }

  async failSubmit(draftId: string): Promise<{ kept: boolean }> {
    return await this.ctx.storage.transaction(async (txn) => {
      const pending = await txn.get<PendingSubmission>(PENDING_SUBMIT_KEY);
      if (pending && pending.draftId === draftId) {
        // Keep draft intact; allow retry. Remove pending marker so a retry can reserve again cleanly.
        await txn.delete(PENDING_SUBMIT_KEY);
      }
      return { kept: true };
    });
  }

  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const updatedAtMs = Date.parse(draft.updatedAt);
    if (!Number.isFinite(updatedAtMs)) {
      // Corrupt timestamp; clear safely.
      await this.clearDraftStorage();
      return;
    }
    const expiresAtMs = updatedAtMs + DRAFT_TTL_MS;
    const nowMs = Date.now();
    if (nowMs < expiresAtMs) {
      // Draft was updated or alarm fired early; reschedule.
      await this.ctx.storage.setAlarm(expiresAtMs);
      return;
    }
    // Expired draft: clear only draft state. Never touch Neon orders.
    await this.clearDraftStorage();
  }
}