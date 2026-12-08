import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { UserState } from "../src/user-state";
import { tenantObjectName, type TenantContext } from "../src/tenant";

const tenantA1: TenantContext = { userId: "user-a1", email: "a1@example.com", orgId: "org-a", role: "admin", tier: "shared" };
const tenantA2: TenantContext = { userId: "user-a2", email: "a2@example.com", orgId: "org-a", role: "member", tier: "shared" };
const tenantB1: TenantContext = { userId: "user-b1", email: "b1@example.com", orgId: "org-b", role: "admin", tier: "shared" };
// Same userId as tenantA1 but different org - must map to a different DO.
const tenantBsameUser: TenantContext = { userId: "user-a1", email: "a1@example.com", orgId: "org-b", role: "member", tier: "shared" };

async function withClient<T>(tenant: TenantContext, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-11-test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = await createServer(tenant);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function getStub(tenant: TenantContext) {
  const name = tenantObjectName(tenant, "state");
  const id = env.USER_STATE.idFromName(name);
  return { name, id, stub: env.USER_STATE.get(id) };
}

async function resetDraftRate(tenant: TenantContext) {
  const { stub } = getStub(tenant);
  await stub.clearDraft();
  // clear draft removes alarm/draft/pending; rate timestamps remain by design in storage.
  // For isolated tests, use unique tenants. This helper is only for cleanup readability.
}

describe("Step 11 Durable Object identity", () => {
  it("derives the DO name from verified tenant+user only (org:<orgId>:user:<userId>:state)", () => {
    expect(tenantObjectName(tenantA1)).toBe("org:org-a:user:user-a1:state");
    expect(tenantObjectName(tenantA2)).toBe("org:org-a:user:user-a2:state");
    expect(tenantObjectName(tenantB1)).toBe("org:org-b:user:user-b1:state");
  });

  it("same authenticated user resolves to the same object name/id", () => {
    const a = getStub(tenantA1);
    const b = getStub({ ...tenantA1, email: "other@example.com" }); // same verified identity
    expect(a.name).toBe(b.name);
    expect(a.id.toString()).toBe(b.id.toString());
  });

  it("different users in the same org resolve to different objects", () => {
    const a = getStub(tenantA1);
    const b = getStub(tenantA2);
    expect(a.name).not.toBe(b.name);
    expect(a.id.toString()).not.toBe(b.id.toString());
  });

  it("same user id in two different organizations resolves to different objects", () => {
    const a = getStub(tenantA1);
    const b = getStub(tenantBsameUser);
    expect(tenantA1.userId).toBe(tenantBsameUser.userId);
    expect(tenantA1.orgId).not.toBe(tenantBsameUser.orgId);
    expect(a.name).not.toBe(b.name);
    expect(a.id.toString()).not.toBe(b.id.toString());
  });

  it("rejects missing tenant identity (cannot name object without verified context)", () => {
    expect(() => tenantObjectName({ orgId: "", userId: "u" })).toThrow(/Missing tenant context/);
    expect(() => tenantObjectName({ orgId: "o", userId: "" })).toThrow(/Missing tenant context/);
  });
});

describe("Step 11 draft operations (Durable Object)", () => {
  it("add item, view draft, clear draft for the same authenticated user", async () => {
    const tenant: TenantContext = { userId: "draft-u1", email: "d1@example.com", orgId: "org-draft-a", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);

    const before = await stub.viewDraft();
    expect(before.empty).toBe(true);

    const draft1 = await stub.addDraftItem({ product_id: "prod-1", quantity: 2, customerId: "cust-1", orderNumber: "ORD-1" });
    expect(draft1.items).toEqual([{ product_id: "prod-1", quantity: 2 }]);
    expect(draft1.customerId).toBe("cust-1");
    expect(draft1.orderNumber).toBe("ORD-1");
    expect(draft1.draftId).toBeTruthy();

    const draft2 = await stub.addDraftItem({ product_id: "prod-2", quantity: 1 });
    expect(draft2.items).toHaveLength(2);
    expect(draft2.items).toEqual([
      { product_id: "prod-1", quantity: 2 },
      { product_id: "prod-2", quantity: 1 },
    ]);

    const viewed = await stub.viewDraft();
    expect(viewed.empty).toBe(false);
    expect(viewed.draft?.items).toHaveLength(2);
    expect(viewed.draft?.draftId).toBe(draft1.draftId);

    const cleared = await stub.clearDraft();
    expect(cleared.cleared).toBe(true);
    expect(cleared.draftId).toBe(draft1.draftId);

    const after = await stub.viewDraft();
    expect(after.empty).toBe(true);
    expect(after.draft).toBeNull();
  });

  it("merges quantity when same product is added again", async () => {
    const tenant: TenantContext = { userId: "draft-merge", email: "m@example.com", orgId: "org-draft-a", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    await stub.addDraftItem({ product_id: "prod-1", quantity: 2 });
    const draft = await stub.addDraftItem({ product_id: "prod-1", quantity: 3 });
    expect(draft.items).toEqual([{ product_id: "prod-1", quantity: 5 }]);
  });

  it("rejects invalid draft quantity/business constraints", async () => {
    const tenant: TenantContext = { userId: "draft-bad", email: "bad@example.com", orgId: "org-draft-a", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    // quantity validation is enforced at tool/schema layer; DO stores what it receives.
    const d = await stub.addDraftItem({ product_id: "prod-1", quantity: 2 });
    expect(d.items[0].quantity).toBe(2);
    // but huge total is blocked by DO guard
    const t2: TenantContext = { userId: "draft-big", email: "big@example.com", orgId: "org-draft-a", role: "member", tier: "shared" };
    const s2 = getStub(t2).stub;
    await s2.clearDraft();
    let err: unknown;
    try {
      await s2.addDraftItem({ product_id: "prod-1", quantity: 10001 });
    } catch (e) {
      err = e;
    }
    expect(String((err as any)?.message ?? err)).toMatch(/too large/);
  });
});

describe("Step 11 draft tools via MCP (real in-process MCP, DO-backed)", () => {
  it("registers draft tools and keeps existing tools/widgets", async () => {
    const tenant: TenantContext = { userId: "tool-list", email: "tl@example.com", orgId: "org-tools", role: "admin", tier: "shared" };
    await withClient(tenant, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("add_to_draft");
      expect(names).toContain("view_draft");
      expect(names).toContain("clear_draft");
      expect(names).toContain("submit_draft");
      // regressions
      expect(names).toContain("list_orders");
      expect(names).toContain("get_sales_summary");
      expect(names).toContain("create_order");
      expect(names).toContain("update_company_playbook");
      expect(names).toContain("search_sales_policy");
      expect(names).toContain("find_products");
      expect(names).toContain("add_policy_document");
    });
  });

  it("view_draft returns clear empty response when no draft exists", async () => {
    const tenant: TenantContext = { userId: "empty-draft", email: "e@example.com", orgId: "org-tools", role: "member", tier: "shared" };
    await withClient(tenant, async (client) => {
      const res = await client.callTool({ name: "view_draft", arguments: {} });
      expect(res.isError).toBeFalsy();
      const sc = (res.structuredContent ?? {}) as any;
      expect(sc.draft.empty).toBe(true);
      expect(sc.draft.items).toEqual([]);
      const text = (res.content as any[]).map((c) => c.text).join("\n");
      expect(text.toLowerCase()).toContain("empty");
    });
  });

  it("add_to_draft validates input (schema rejects bad quantity)", async () => {
    const tenant: TenantContext = { userId: "bad-qty", email: "bq@example.com", orgId: "org-tools", role: "member", tier: "shared" };
    await withClient(tenant, async (client) => {
      const res = await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-1", quantity: 0 } });
      // MCP SDK may surface schema validation as an isError tool result.
      expect(res.isError).toBe(true);
      const text = (res.content as any[]).map((c) => c.text ?? "").join("\n");
      expect(text.toLowerCase()).toMatch(/invalid|quantity|too small|>=1/);
    });
  });

  it("add_to_draft then view_draft persists across tool calls for same user", async () => {
    const tenant: TenantContext = { userId: "multi-call", email: "mc@example.com", orgId: "org-tools", role: "member", tier: "shared" };
    await withClient(tenant, async (client) => {
      const add = await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-1", quantity: 2, customer_id: "cust-1", order_number: "ORD-100" } });
      expect(add.isError).toBeFalsy();
      const view = await client.callTool({ name: "view_draft", arguments: {} });
      const sc = (view.structuredContent ?? {}) as any;
      expect(sc.draft.empty).toBe(false);
      expect(sc.draft.itemCount).toBe(1);
      expect(sc.draft.customerId).toBe("cust-1");
      expect(sc.draft.orderNumber).toBe("ORD-100");
    });
  });

  it("clear_draft clears only the current user's draft", async () => {
    const tenant: TenantContext = { userId: "clear-me", email: "clear@example.com", orgId: "org-tools", role: "member", tier: "shared" };
    await withClient(tenant, async (client) => {
      await client.callTool({ name: "add_to_draft", arguments: { product_id: "prod-1", quantity: 1 } });
      const cleared = await client.callTool({ name: "clear_draft", arguments: {} });
      expect(cleared.isError).toBeFalsy();
      const view = await client.callTool({ name: "view_draft", arguments: {} });
      expect(((view.structuredContent ?? {}) as any).draft.empty).toBe(true);
    });
  });
});

describe("Step 11 tenant isolation (DO state)", () => {
  it("user in org A cannot see or clear org B draft (different DOs)", async () => {
    const a: TenantContext = { userId: "iso-user", email: "a@example.com", orgId: "org-iso-a", role: "member", tier: "shared" };
    const b: TenantContext = { userId: "iso-user", email: "b@example.com", orgId: "org-iso-b", role: "member", tier: "shared" };

    const { stub: stubA } = getStub(a);
    const { stub: stubB } = getStub(b);
    await stubA.clearDraft();
    await stubB.clearDraft();

    await stubA.addDraftItem({ product_id: "prod-A", quantity: 1, customerId: "cust-A" });
    await stubB.addDraftItem({ product_id: "prod-B", quantity: 2, customerId: "cust-B" });

    const viewA = await stubA.viewDraft();
    const viewB = await stubB.viewDraft();
    expect(viewA.draft?.items).toEqual([{ product_id: "prod-A", quantity: 1 }]);
    expect(viewB.draft?.items).toEqual([{ product_id: "prod-B", quantity: 2 }]);
    expect(viewA.draft?.draftId).not.toBe(viewB.draft?.draftId);

    await stubA.clearDraft();
    const afterA = await stubA.viewDraft();
    const afterB = await stubB.viewDraft();
    expect(afterA.empty).toBe(true);
    expect(afterB.draft?.items).toEqual([{ product_id: "prod-B", quantity: 2 }]); // B untouched
  });

  it("different users in same org have isolated drafts", async () => {
    const a: TenantContext = { userId: "same-org-u1", email: "u1@example.com", orgId: "org-same", role: "member", tier: "shared" };
    const b: TenantContext = { userId: "same-org-u2", email: "u2@example.com", orgId: "org-same", role: "member", tier: "shared" };
    const { stub: sa } = getStub(a);
    const { stub: sb } = getStub(b);
    await sa.clearDraft();
    await sb.clearDraft();
    await sa.addDraftItem({ product_id: "prod-A", quantity: 1 });
    await sb.addDraftItem({ product_id: "prod-B", quantity: 1 });
    expect((await sa.viewDraft()).draft?.items[0].product_id).toBe("prod-A");
    expect((await sb.viewDraft()).draft?.items[0].product_id).toBe("prod-B");
  });

  it("tool calls do not accept org/user/object identifiers (schema has no such fields)", async () => {
    const tenant: TenantContext = { userId: "schema-user", email: "s@example.com", orgId: "org-schema", role: "member", tier: "shared" };
    await withClient(tenant, async (client) => {
      const tools = (await client.listTools()).tools;
      for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
        const tool = tools.find((t) => t.name === name) as any;
        expect(tool).toBeTruthy();
        const props = Object.keys(tool.inputSchema?.properties ?? {});
        for (const forbidden of ["orgId", "org_id", "userId", "user_id", "objectName", "object_name", "stub", "durableObjectId"]) {
          expect(props).not.toContain(forbidden);
        }
      }
    });
  });
});