import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import type { TenantContext } from "../src/tenant";

/**
 * Regression tests for the two read-only tools that failed on the live
 * connector: `list_customers` and `list_recent_events`.
 *
 * The database layer is stubbed to return zero rows, which is the real state of
 * the production Step 15 branch for the signed-in company. An empty page must
 * be a normal successful result: the handler must not throw, the structured
 * content must match the declared output schema, and the text must say 0.
 *
 * A required output field that the handler never returns (the defect that broke
 * `get_environment_info` before it was removed) fails these tests.
 */
vi.mock("../src/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db")>();
  const emptySql = async () => [] as never[];
  return {
    ...actual,
    forTenant: async (_tenant: unknown, fn: (sql: unknown) => Promise<unknown>) => fn(emptySql),
    tenantQuery: async () => [],
  };
});

const { createServer } = await import("../src/index");

const tenant: TenantContext = {
  userId: "user-read-tools",
  email: "read-tools@example.com",
  orgId: "org-read-tools",
  role: "member",
  tier: "shared",
};

async function withServer<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step15-read-tools", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = await createServer(tenant);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

describe("Step 15 read-only tools with an empty result", () => {
  it("list_customers({limit:10}) returns a valid empty page, not an error", async () => {
    await withServer(async (client) => {
      const result = await client.callTool({ name: "list_customers", arguments: { limit: 10 } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        orgId: tenant.orgId,
        customers: [],
        nextCursor: null,
        limit: 10,
      });
      expect(textOf(result.content)).toContain("0 customer(s)");
    });
  });

  it("list_recent_events({limit:20,name}) returns a valid empty page for the name filter", async () => {
    await withServer(async (client) => {
      const result = await client.callTool({
        name: "list_recent_events",
        arguments: { limit: 20, name: "sales.threshold_reached" },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ orgId: tenant.orgId, events: [], nextBefore: null });
      expect(textOf(result.content)).toContain("0 recent event(s)");
    });
  });

  it("list_recent_events({limit:20}) returns a valid empty page without a filter", async () => {
    await withServer(async (client) => {
      const result = await client.callTool({ name: "list_recent_events", arguments: { limit: 20 } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ orgId: tenant.orgId, events: [], nextBefore: null });
    });
  });

  it("rejects an unknown event name instead of silently returning everything", async () => {
    await withServer(async (client) => {
      // The input schema only allows the two real event names, so this is a
      // validation error and never an unfiltered query.
      const result = await client.callTool({ name: "list_recent_events", arguments: { name: "order.deleted" } });
      expect(result.isError).toBe(true);
      expect(textOf(result.content)).toContain("Input validation error");
      expect(result.structuredContent).toBeUndefined();
    });
  });
});
