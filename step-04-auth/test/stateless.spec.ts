import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import worker, { createServer } from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";
import type { TenantContext } from "../src/tenant";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

type ResultLike = {
  isError?: boolean;
  content: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

function textFrom(content: ResultLike["content"]): string {
  return content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

async function withTenant<T>(tenant: TenantContext, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-04-test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = createServer(tenant);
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
  return { userId: seed.userId, email: seed.email, orgId: seed.orgId, role: seed.role };
}

beforeAll(async () => {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
});

describe("learn-mcp-step-04 auth", () => {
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

describe("unified Step 01 tools", () => {
  it("registers greet and executes it with original schema and behavior", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("greet");
      const tool = tools.find((item) => item.name === "greet");
      expect(tool?.description).toBe("Greet a person by name. Use when the user asks for a greeting or asks you to say hello to someone.");
      expect(tool?.inputSchema).toMatchObject({ type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 100 } } });
      const result = await client.callTool({ name: "greet", arguments: { name: "Ada" } });
      expect(result.isError).not.toBe(true);
      expect(textFrom(result.content)).toBe("Hello, Ada! Welcome to Stockroom's sales assistant.");
      expect(result.structuredContent).toEqual({ greeting: "Hello, Ada! Welcome to Stockroom's sales assistant." });
    });
  });

  it("registers get_time and executes it with original schema and behavior", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const { tools } = await client.listTools();
      const tool = tools.find((item) => item.name === "get_time");
      expect(tool?.description).toBe("Return the current date and time. Use when the user asks what time it is, optionally in a named IANA time zone such as 'Europe/London'.");
      expect(tool?.inputSchema).toMatchObject({ type: "object", properties: { timezone: { type: "string", minLength: 1, maxLength: 64 } } });
      const utc = await client.callTool({ name: "get_time", arguments: {} });
      expect(utc.isError).not.toBe(true);
      expect(textFrom(utc.content)).toMatch(/^Current time in UTC:/);
      expect(utc.structuredContent).toMatchObject({ timezone: "UTC" });
      const london = await client.callTool({ name: "get_time", arguments: { timezone: "Europe/London" } });
      expect(london.isError).not.toBe(true);
      expect(textFrom(london.content)).toMatch(/^Current time in Europe\/London:/);
      expect(london.structuredContent).toMatchObject({ timezone: "Europe/London" });
      const invalid = await client.callTool({ name: "get_time", arguments: { timezone: "Not/AZone" } });
      expect(invalid.isError).toBe(true);
    });
  });
});

describe("unified Step 02 Notes tools", () => {
  it("registers every original Notes CRUD tool", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "create_note",
        "delete_note",
        "get_note",
        "get_time",
        "greet",
        "list_company_members",
        "list_notes",
      ]);
      expect(tools.find((tool) => tool.name === "list_notes")?.inputSchema).toMatchObject({ type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 } } });
      expect(tools.find((tool) => tool.name === "get_note")?.inputSchema).toMatchObject({ type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 64 } } });
      expect(tools.find((tool) => tool.name === "create_note")?.inputSchema).toMatchObject({ type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 1000 } } });
      expect(tools.find((tool) => tool.name === "delete_note")?.inputSchema).toMatchObject({ type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 64 } } });
    });
  });

  it("creates, reads, lists and deletes real notes in existing persistent KV storage", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const created = await client.callTool({ name: "create_note", arguments: { text: "Called Ali; wants a price list." } });
      expect(created.isError).not.toBe(true);
      const note = (created.structuredContent as { note?: { id: string; text: string; createdAt: string } }).note;
      expect(note?.text).toBe("Called Ali; wants a price list.");
      expect(note?.createdAt).toBeTruthy();

      const read = await client.callTool({ name: "get_note", arguments: { id: note!.id } });
      expect(read.isError).not.toBe(true);
      expect((read.structuredContent as { note: { text: string } }).note.text).toBe(note!.text);

      const listed = await client.callTool({ name: "list_notes", arguments: { limit: 50 } });
      expect(listed.isError).not.toBe(true);
      const notes = (listed.structuredContent as { notes: Array<{ id: string }> }).notes;
      expect(notes.map((item) => item.id)).toContain(note!.id);

      const raw = await env.NOTES.get(`org:org-a:user:user-a:note:${note!.id}`);
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw!)).toMatchObject({ id: note!.id, text: note!.text });

      const deleted = await client.callTool({ name: "delete_note", arguments: { id: note!.id } });
      expect(deleted.isError).not.toBe(true);
      expect(deleted.structuredContent).toEqual({ id: note!.id, deleted: true });
      expect(await env.NOTES.get(`org:org-a:user:user-a:note:${note!.id}`)).toBeNull();

      const missing = await client.callTool({ name: "get_note", arguments: { id: note!.id } });
      expect(missing.isError).toBe(true);
      expect(textFrom(missing.content)).toContain("list_notes");
    });
  });
});

describe("unified Step 03 resources and prompt", () => {
  it("lists note template and reads actual note text", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const text = "Follow up with Karachi Foods next Monday.";
      const created = await client.callTool({ name: "create_note", arguments: { text } });
      const id = (created.structuredContent as { note: { id: string } }).note.id;
      const uri = `note://${id}`;

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates).toEqual(expect.arrayContaining([expect.objectContaining({ uriTemplate: "note://{id}", name: "note" })]));
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toContain(uri);
      const result = await client.readResource({ uri });
      expect(result.contents).toHaveLength(1);
      const content = result.contents[0];
      if (!content || !("text" in content)) throw new Error("Expected text resource");
      expect(content.uri).toBe(uri);
      expect(content.mimeType).toBe("text/plain");
      expect(content.text).toBe(text);

      await client.callTool({ name: "delete_note", arguments: { id } });
    });
  });

  it("rejects invalid and missing note resources", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      await expect(client.readResource({ uri: "note://does-not-exist" })).rejects.toThrow(/not found/i);
      await expect(client.readResource({ uri: "note://bad id" })).rejects.toThrow(/invalid/i);
    });
  });

  it("lists summarize_notes and retrieves prompt with and without tag", async () => {
    await withTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" }, async (client) => {
      const { prompts } = await client.listPrompts();
      expect(prompts).toEqual(expect.arrayContaining([expect.objectContaining({ name: "summarize_notes", title: "Summarize my notes" })]));

      const withoutTag = await client.getPrompt({ name: "summarize_notes" });
      const text = textFrom(withoutTag.messages.map((message) => message.content.type === "text" ? { type: "text", text: message.content.text } : { type: message.content.type }));
      expect(text).toContain("Summarize this week's sales notes.");
      expect(text).toContain("list_notes");
      expect(text).toContain("note://");
      expect(text).toContain("resources/read");

      const withTag = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "price" } });
      const taggedText = textFrom(withTag.messages.map((message) => message.content.type === "text" ? { type: "text", text: message.content.text } : { type: message.content.type }));
      expect(taggedText).toContain('Summarize this week\'s sales notes that contain "price".');
      expect(withTag.description).toBe("Summarize the week's sales notes");
    });
  });
});

describe("Step 04 tenant isolation and roles", () => {
  it("keeps one user's notes private from another tenant", async () => {
    const tenantA = await seedTenant({ userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin" });
    const tenantB = await seedTenant({ userId: "user-b", email: "b@example.com", orgId: "org-b", role: "admin" });

    await withTenant(tenantA, async (client) => {
      const created = await client.callTool({ name: "create_note", arguments: { text: "Private note for company A." } });
      const id = (created.structuredContent as { note: { id: string } }).note.id;
      await withTenant(tenantB, async (other) => {
        const read = await other.callTool({ name: "get_note", arguments: { id } });
        expect(read.isError).toBe(true);
        const resource = await other.listResources();
        expect(resource.resources.map((item) => item.uri)).not.toContain(`note://${id}`);
      });
    });
  });

  it("blocks member from admin-only list_company_members", async () => {
    await withTenant({ userId: "user-m", email: "m@example.com", orgId: "org-m", role: "member" }, async (client) => {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textFrom(result.content)).toContain("Forbidden");
    });
  });

  it("lets admin list company members", async () => {
    const tenant = await seedTenant({ userId: "user-admin", email: "admin@example.com", orgId: "org-admin", role: "admin" });
    await withTenant(tenant, async (client) => {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).not.toBe(true);
      const members = (result.structuredContent as { members: Array<{ userId: string; role: string }> }).members;
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ userId: "user-admin", role: "admin" });
    });
  });
});
