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
        "recover_import",
        "remove_member",
        "search_sales_policy",
        "start_sales_report",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
        "view_draft",
      ]);
      for (const name of ["answer_business_question", "compare_designs", "describe_schema", "get_environment_info", "get_sales_summary", "get_my_organization", "list_company_members", "list_customers", "list_orders", "list_my_companies", "get_company_settings", "search_sales_policy", "find_products", "view_draft"]) {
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

  it("exposes Tasks as protocol methods, not tools, and the report tools keep their range contract", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" }, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
        expect(names).not.toContain(method);
      }
      const start = tools.find((tool) => tool.name === "start_sales_report");
      expect(start).toBeTruthy();
      const outputProps = Object.keys((start?.outputSchema?.properties ?? {}) as Record<string, unknown>);
      expect(outputProps).toEqual(expect.arrayContaining(["reportId", "year", "endYear", "status", "reused", "confirmationRequired", "message"]));
      const status = tools.find((tool) => tool.name === "get_report_status");
      expect(((status?._meta ?? {}) as any).ui?.resourceUri).toBe("ui://widgets/task-status.html");
      expect(Object.keys((status?.outputSchema?.properties ?? {}) as Record<string, unknown>)).toContain("endYear");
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

  it("registers list_customers as a read-only tenant-scoped customer directory", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "member", tier: "shared" }, async (client) => {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "list_customers");
      expect(tool).toBeTruthy();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      const props = Object.keys(tool?.inputSchema?.properties ?? {});
      expect(props.sort()).toEqual(["cursor", "limit", "search"]);
      for (const forbidden of ["orgId", "org_id", "userId", "user_id", "customerId", "customer_id"]) {
        expect(props).not.toContain(forbidden);
      }
    });
  });

  it("returns the signed-in user's active organization without accepting an org id", async () => {
    const tenant = await seedTenant({ userId: "user-org-info", email: "orginfo@example.com", orgId: "org-active-info", role: "member" });
    await withTenant(tenant, async (client) => {
      const result = await client.callTool({ name: "get_my_organization", arguments: {} });
      expect(result.isError).toBeFalsy();
      const sc = (result.structuredContent ?? {}) as { orgId?: string; name?: string; role?: string; tier?: string };
      expect(sc.orgId).toBe("org-active-info");
      expect(sc.name).toContain("orginfo@example.com");
      expect(sc.role).toBe("member");
      expect(sc.tier).toBe("shared");
    });
  });

  it("admin-only get_environment_info returns safe identifiers only and blocks members", async () => {
    await withTenant({ userId: "user-env-info-m", email: "envinfo-m@example.com", orgId: "org-env-info-m", role: "member", tier: "shared" }, async (client) => {
      const denied = await client.callTool({ name: "get_environment_info", arguments: {} });
      expect(denied.isError).toBe(true);
      expect(textFrom(denied.content)).toContain("Forbidden");
    });
    const tenant = await seedTenant({ userId: "user-env-info-a", email: "envinfo-a@example.com", orgId: "org-env-info-a", role: "admin" });
    await withTenant(tenant, async (client) => {
      const result = await client.callTool({ name: "get_environment_info", arguments: {} });
      expect(result.isError).toBeFalsy();
      const sc = (result.structuredContent ?? {}) as {
        workerName?: string;
        hyperdriveConfigured?: boolean;
        configuredHyperdriveId?: string | null;
        configuredHyperdriveIdSource?: string;
        runtimeDatabaseIdentity?: { status?: string; databaseName?: string | null; databaseUser?: string | null; note?: string };
        queueProducerConfigured?: boolean;
        queueConsumerConfigured?: boolean;
        queueDeadLetterQueueConfigured?: boolean;
        callerTier?: string;
      };
      expect(sc.workerName).toBe("learn-mcp-step-14");
      expect(typeof sc.hyperdriveConfigured).toBe("boolean");
      // Configured ID is reported as config-only (not runtime-verified).
      // These are the production defaults, which apply when the Worker binds no
      // WORKER_NAME/HYPERDRIVE_ID override (staging binds both).
      expect(sc.configuredHyperdriveId).toBe("a9f5a1b9774448a1bb15adab0c2e2470");
      expect(String(sc.configuredHyperdriveIdSource)).toMatch(/not runtime-verified/i);
      // Runtime identity is explicit about verification status; it must never be a silent "verified" without a probe.
      expect(["verified", "not_verified"]).toContain(sc.runtimeDatabaseIdentity?.status);
      expect(String(sc.runtimeDatabaseIdentity?.note ?? "")).toMatch(/not independently prove|not verified|verified via safe read-only query/i);
      expect(typeof sc.queueProducerConfigured).toBe("boolean");
      expect(typeof sc.queueConsumerConfigured).toBe("boolean");
      expect(typeof sc.queueDeadLetterQueueConfigured).toBe("boolean");
      expect(["shared", "dedicated"]).toContain(sc.callerTier);
      const serialized = JSON.stringify(sc);
      expect(serialized).not.toMatch(/postgres(ql)?:\/\//);
      expect(serialized).not.toMatch(/password/i);
      expect(serialized).not.toMatch(/connectionString/i);
      expect(serialized).not.toMatch(/secret/i);
      // no raw token value
      expect(serialized).not.toMatch(/Bearer\s+[A-Za-z0-9._-]+/);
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