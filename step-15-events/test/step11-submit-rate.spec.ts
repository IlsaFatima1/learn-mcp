import { env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { tenantObjectName, type TenantContext } from "../src/tenant";

async function withClient<T>(tenant: TenantContext, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-11-rl-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = await createServer(tenant);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
    // Ensure all pending promises are resolved before context teardown
    // Helps prevent pg-cloudflare socket close errors
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function getStub(tenant: TenantContext) {
  const name = tenantObjectName(tenant, "state");
  const id = env.USER_STATE.idFromName(name);
  return { name, id, stub: env.USER_STATE.get(id) };
}

describe("Step 11 rate limit enforced on write tools (MCP)", () => {
  it("rejects the 21st write tool call with stable RATE_LIMITED and does not modify draft", async () => {
    const tenant: TenantContext = { userId: "rl-tool", email: "rlt@example.com", orgId: "org-rltool", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();

    await withClient(tenant, async (client) => {
      // 1 write: add_to_draft
      const first = await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-1", quantity: 1, customer_id: "cust-1", order_number: "ORD-1" } });
      expect(first.isError).toBeFalsy();

      // Consume remaining 19 writes directly at DO (same user) to reach limit.
      const now = Date.now();
      // We already consumed 1 via tool; consume 19 more.
      for (let i = 0; i < 19; i++) {
        const r = await stub.checkAndConsumeWrite(now + 1000 + i);
        expect(r.allowed).toBe(true);
      }

      // 21st write attempt via tool must be rejected and must NOT modify draft.
      const blocked = await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-2", quantity: 5 } });
      expect(blocked.isError).toBe(true);
      const text = (blocked.content as any[]).map((c) => c.text).join("\n");
      expect(text).toContain("RATE_LIMITED");
      expect(text.toLowerCase()).toContain("do not retry immediately");
      const sc = (blocked.structuredContent ?? {}) as any;
      expect(sc.code).toBe("RATE_LIMITED");
      expect(sc.retryAfterSeconds).toBeGreaterThan(0);
      expect(typeof sc.resetAt).toBe("string");

      // Draft unchanged (still only prod-1).
      const view = await client.callTool({ name: "view_draft", arguments: {} });
      expect(view.isError).toBeFalsy();
      const draft = ((view.structuredContent ?? {}) as any).draft;
      expect(draft.items).toEqual([{ product_id: "prod-1", quantity: 1 }]);
    });
  });

  it("view_draft is read-only and does not consume write limit", async () => {
    const tenant: TenantContext = { userId: "rl-read", email: "rlread@example.com", orgId: "org-rltool", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    const before = await stub.getRateLimitStatus(Date.now());
    await withClient(tenant, async (client) => {
      for (let i = 0; i < 5; i++) {
        const res = await client.callTool({ name: "view_draft", arguments: {} });
        expect(res.isError).toBeFalsy();
      }
    });
    const after = await stub.getRateLimitStatus(Date.now());
    expect(after.remaining).toBe(before.remaining);
  });
});

describe("Step 11 submit_draft idempotency / failure handling (DO state machine)", () => {
  it("reserveSubmit returns same orderId for same draft on retry (lost response before clear)", async () => {
    const tenant: TenantContext = { userId: "idem-1", email: "idem@example.com", orgId: "org-idem", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    const draft = await stub.addDraftItem({ product_id: "prod-1", quantity: 2, customerId: "cust-1", orderNumber: "ORD-IDEM" });

    const r1 = await stub.reserveSubmit({ orderNumber: "ORD-IDEM", customerId: "cust-1", orderDate: "2026-12-06", orderStatus: "paid" });
    expect(r1.status).toBe("reserved");
    if (r1.status !== "reserved") throw new Error("expected reserved");
    expect(r1.draftId).toBe(draft.draftId);
    expect(r1.orderId).toBe(`ord-${draft.draftId}`);

    // Simulate: Neon saved the order but response lost before completeSubmit.
    // Retry reserveSubmit must return same reservation/orderId (idempotent).
    const r2 = await stub.reserveSubmit({ orderNumber: "ORD-IDEM", customerId: "cust-1", orderDate: "2026-12-06", orderStatus: "paid" });
    expect(r2.status).toBe("reserved");
    if (r2.status !== "reserved") throw new Error("expected reserved");
    expect(r2.draftId).toBe(draft.draftId);
    expect(r2.orderId).toBe(r1.orderId);

    // Completing submit clears draft.
    await stub.completeSubmit(r1.draftId, { order_id: r1.orderId, order_number: "ORD-IDEM" });
    const after = await stub.viewDraft();
    expect(after.empty).toBe(true);

    // New draft gets a new draftId.
    const draft2 = await stub.addDraftItem({ product_id: "prod-2", quantity: 1, customerId: "cust-1", orderNumber: "ORD-IDEM-2" });
    expect(draft2.draftId).not.toBe(draft.draftId);
  });

  it("failed submit keeps draft (Neon failure) and allows retry", async () => {
    const tenant: TenantContext = { userId: "idem-fail", email: "idemf@example.com", orgId: "org-idem", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    const draft = await stub.addDraftItem({ product_id: "prod-1", quantity: 2, customerId: "cust-1", orderNumber: "ORD-FAIL" });

    const r1 = await stub.reserveSubmit({ orderNumber: "ORD-FAIL", customerId: "cust-1", orderDate: null, orderStatus: "paid" });
    expect(r1.status).toBe("reserved");
    if (r1.status !== "reserved") return;

    // Simulate Neon failure before completion.
    await stub.failSubmit(r1.draftId);

    // Draft must still be present.
    const view = await stub.viewDraft();
    expect(view.empty).toBe(false);
    expect(view.draft?.draftId).toBe(draft.draftId);
    expect(view.draft?.items).toEqual([{ product_id: "prod-1", quantity: 2 }]);

    // Retry gets same deterministic order id for same draft.
    const r2 = await stub.reserveSubmit({ orderNumber: "ORD-FAIL", customerId: "cust-1", orderDate: null, orderStatus: "paid" });
    expect(r2.status).toBe("reserved");
    if (r2.status !== "reserved") return;
    expect(r2.orderId).toBe(r1.orderId);
    expect(r2.draftId).toBe(draft.draftId);
  });

  it("submit_draft tool keeps draft when Neon create_order fails (local no-DB env)", async () => {
    const tenant: TenantContext = { userId: "submit-fail", email: "sf@example.com", orgId: "org-submit", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();

    await withClient(tenant, async (client) => {
      await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-1", quantity: 1, customer_id: "cust-1", order_number: "ORD-FAIL-1" } });
      const res = await client.callTool({ name: "submit_draft", arguments: {} });
      // No real Neon in this local test env, so createOrder should fail; draft must remain.
      expect(res.isError).toBe(true);
      const text = (res.content as any[]).map((c) => c.text).join("\n");
      expect(text.toLowerCase()).toContain("draft kept");
    });

    const draft = await stub.viewDraft();
    expect(draft.empty).toBe(false);
    expect(draft.draft?.items).toHaveLength(1);
    expect(draft.draft?.orderNumber).toBe("ORD-FAIL-1");
  });

  afterAll(async () => {
    // Ensure all pending promises are settled to prevent
    // unhandled rejections from pg-cloudflare socket errors.
    // pg-cloudflare sockets can cause unhandled rejections if not properly
    // cleaned up during test teardown. A short delay helps ensure all
    // pending operations complete before the context tears down.
    await new Promise(resolve => setTimeout(resolve, 200));
  });
  it("submit_draft rejects empty draft", async () => {
    const tenant: TenantContext = { userId: "submit-empty", email: "se@example.com", orgId: "org-submit", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    await withClient(tenant, async (client) => {
      const res = await client.callTool({ name: "submit_draft", arguments: { order_number: "ORD-X", customer_id: "cust-1" } });
      expect(res.isError).toBe(true);
      expect((res.content as any[]).map((c:any)=>c.text).join(" ").toLowerCase()).toContain("empty");
    });
  });
});