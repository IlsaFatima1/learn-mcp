import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import worker, { createServer } from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";
import { ensureTenantSchema } from "../src/tenant";
import type { TenantContext } from "../src/tenant";
import { BUSINESS_QUESTIONS } from "../src/sales";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function textFrom(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

// Set the DATABASE_URL for PostgreSQL connection
process.env.DATABASE_URL = "postgresql://step15_app:b1D_syymX509h6I2W9LM1axnCBFKnMBq@ep-proud-grass-bdqbotpz-pooler.c-8.us-east-2.aws.neon.tech/neondb?channel_binding=require&sslmode=require";

// DO NOT mock pg - use the real database connection via DATABASE_URL

async function withTenant<T>(
  tenant: TenantContext,
  run: (client: Client) => Promise<T>
): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-05-test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = await createServer(tenant);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    // Ensure all pending promises are resolved before context teardown
    // to prevent pg-cloudflare socket close errors
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

// Ensure D1 schema is created before any tests run
beforeAll(async () => {
  // Execute the auth schema SQL to create tables
  await env.DB.exec(AUTH_SCHEMA_SQL);
  await ensureTenantSchema();
});

// Helper to seed member data for a specific test
async function seedMemberData(orgId: string, userId: string, role: string) {
  const now = new Date().toISOString();
  const orgResult = await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, orgId, orgId, now).run();
  const userResult = await env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").bind(userId, userId, `${userId}@example.com`, 0, now, now).run();
  const memberResult = await env.DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`${orgId}-member`, orgId, userId, role, now).run();
  console.log(`Seeded: org=${orgResult.success}, user=${userResult.success}, member=${memberResult.success}`);
}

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
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } }
        }),
        headers: { "content-type": "application/json" }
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
        "approve_report",
        "bulk_import_orders",
        "clear_draft",
        "compare_designs",
        "create_order",
        "describe_schema",
        "find_products",
        "get_company_settings",
        "get_environment_info",
        "get_import_status",
        "get_my_organization",
        "get_report_status",
        "get_sales_summary",
        "invite_member",
        "list_company_members",
        "list_customers",
        "list_my_companies",
        "list_orders",
        "list_recent_events",
        "recover_import",
        "remove_member",
        "search_sales_policy",
        "start_sales_report",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
        "view_draft",
      ]);
      for (const name of ["answer_business_question", "compare_designs", "describe_schema", "get_environment_info", "get_sales_summary", "get_my_organization", "list_company_members", "list_customers", "list_orders", "list_recent_events", "list_my_companies", "get_company_settings", "search_sales_policy", "find_products", "view_draft"]) {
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

  it("supports exactly ten named business questions", async () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      // This test will use the real PostgreSQL database via DATABASE_URL
      // The NORMALIZED_SQL queries reference tables that exist in the Neon DB
      const result = await client.callTool({ name: "answer_business_question", arguments: { question: 'monthly_revenue' } });
      console.log(`Debug: result.isError=${result.isError}, result.content=${JSON.stringify(result.content)}`);
      // If the test runs without timing out, the DB connection is working
      expect(result.isError).toBeFalsy();
    });
  });

  it("blocks a member from the admin-only list_company_members tool", async () => {
    await withTenant({ userId: "user-m", email: "m@example.com", orgId: "org-m", role: "member", tier: "shared" }, async (client) => {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textFrom(result.content)).toContain("Forbidden");
    });
  });

  it("environment and organization tools never accept org/user ids as input", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      const { tools } = await client.listTools();
      for (const name of ["get_my_organization", "get_environment_info", "list_customers"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool).toBeTruthy();
        const props = Object.keys(tool?.inputSchema?.properties ?? {});
        for (const forbidden of ["orgId", "org_id", "userId", "user_id", "customerId", "customer_id", "importId", "import_id"]) {
          expect(props).not.toContain(forbidden);
        }
      }
    });
  });

  it("lets an admin list the company members", async () => {
    // Seed member data for this test
    await seedMemberData("org-admin", "user-admin", "admin");
    
    await withTenant({ userId: "user-admin", email: "admin@example.com", orgId: "org-admin", role: "admin", tier: "shared" }, async (client) => {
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