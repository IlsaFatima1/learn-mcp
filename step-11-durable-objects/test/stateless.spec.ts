import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import worker, { createServer } from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";
import { ensureTenantSchema } from "../src/tenant";
import type { TenantContext } from "../src/tenant";
import { BUSINESS_QUESTIONS } from "../src/sales";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function textFrom(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

async function withTenant<T>(tenant: TenantContext, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-05-test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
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

async function seedTenant(seed: { userId: string; email: string; orgId: string; role: "admin" | "member" }): Promise<TenantContext> {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(seed.orgId, `${seed.email}'s company`, `company-${seed.orgId}`, now),
    env.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").bind(seed.userId, seed.email, seed.email, 0, now, now),
    env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`member-${seed.userId}`, seed.orgId, seed.userId, seed.role, now),
  ]);
  return { userId: seed.userId, email: seed.email, orgId: seed.orgId, role: seed.role, tier: "shared" };
}

beforeAll(async () => {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
  await ensureTenantSchema();
});

describe("learn-mcp-step-08 auth", () => {
  it("refuses MCP requests without a bearer token with a 401 challenge", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new IncomingRequest("http://test.local/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
        }),
        headers: { "content-type": "application/json" },
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBeTruthy();
    await waitOnExecutionContext(ctx);
  });
});

describe("learn-mcp-step-08 tools", () => {
  it("advertises Step 06/07 tools plus Step 08 semantic search tools", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "add_policy_document",
        "add_to_draft",
        "answer_business_question",
        "clear_draft",
        "compare_designs",
        "create_order",
        "describe_schema",
        "find_products",
        "get_company_settings",
        "get_sales_summary",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "list_orders",
        "remove_member",
        "search_sales_policy",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
        "view_draft",
      ]);
      for (const name of ["answer_business_question", "compare_designs", "describe_schema", "get_sales_summary", "list_company_members", "list_orders", "list_my_companies", "get_company_settings", "search_sales_policy", "find_products", "view_draft"]) {
        const tool = tools.find((item) => item.name === name);
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        expect(tool?.annotations?.destructiveHint).toBe(false);
      }
      expect(tools.find((t) => t.name === "create_order")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((t) => t.name === "add_to_draft")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((t) => t.name === "clear_draft")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((t) => t.name === "submit_draft")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((t) => t.name === "remove_member")?.annotations?.destructiveHint).toBe(true);
    });
  });

  it("does not keep KV notes tools", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      for (const oldName of ["list_notes", "get_note", "create_note", "delete_note"]) {
        expect(names).not.toContain(oldName);
      }
    });
  });

  it("supports exactly ten named business questions and rejects arbitrary SQL", async () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      const result = await client.callTool({ name: "answer_business_question", arguments: { question: "DROP TABLE orders;" } });
      expect(result.isError).toBe(true);
      expect(textFrom(result.content)).not.toContain("DROP TABLE");
    });
  });

  it("blocks a member from the admin-only list_company_members tool", async () => {
    await withTenant({ userId: "user-m", email: "m@example.com", orgId: "org-m", role: "member", tier: "shared" }, async (client) => {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textFrom(result.content)).toContain("Forbidden");
    });
  });

  it("lets an admin list the company members", async () => {
    const tenant = await seedTenant({ userId: "user-admin", email: "admin@example.com", orgId: "org-admin", role: "admin" });
    await withTenant(tenant, async (client) => {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).not.toBe(true);
      const members = (result.structuredContent as { members: Array<{ userId: string; role: string }> }).members;
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ userId: "user-admin", role: "admin" });
    });
  });

  it("blocks a member from admin-only company tools", async () => {
    await withTenant({ userId: "user-m2", email: "m2@example.com", orgId: "org-m2", role: "member", tier: "shared" }, async (client) => {
      for (const call of [
        { name: "update_company_settings", arguments: { currency: "USD" } },
        { name: "invite_member", arguments: { email: "new@example.com", role: "member" } },
        { name: "remove_member", arguments: { email: "someone@example.com" } },
        { name: "add_policy_document", arguments: { documentId: "x", title: "x", content: "1. x" } },
        { name: "update_company_playbook", arguments: { productTerms: "x" } },
      ] as const) {
        const result = await client.callTool(call);
        expect(result.isError).toBe(true);
        expect(textFrom(result.content)).toContain("Forbidden");
      }
    });
  });
});