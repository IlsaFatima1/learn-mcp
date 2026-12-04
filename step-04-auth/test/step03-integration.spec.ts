import { env } from "cloudflare:workers";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import type { TenantContext } from "../src/tenant";

const tenant: TenantContext = { userId: "step03-user", email: "step03@example.com", orgId: "step03-org", role: "admin" };

async function withStep03<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step03-integration-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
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

function textFrom(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

describe("Step 03 resources and prompts integration", () => {
  it("exposes resources/list, resources/read, resources/templates/list, completion and actual KV content", async () => {
    await withStep03(async (client) => {
      const text = "Step 03 actual stored note text for Stockroom.";
      const created = await client.callTool({ name: "create_note", arguments: { text } });
      expect(created.isError).not.toBe(true);
      const id = (created.structuredContent as { note: { id: string } }).note.id;
      const uri = `note://${id}`;

      // Actual persisted KV content, under Step 04 tenant key layout.
      const raw = await env.NOTES.get(`org:step03-org:user:step03-user:note:${id}`);
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw!)).toMatchObject({ id, text });

      const listed = await client.listResources();
      expect(listed.resources).toContainEqual(expect.objectContaining({
        uri,
        name: `Note ${id}`,
        description: expect.stringContaining("Sales note created"),
        mimeType: "text/plain",
      }));

      const read = await client.readResource({ uri });
      expect(read.contents).toHaveLength(1);
      expect(read.contents[0]).toMatchObject({ uri, mimeType: "text/plain", text });

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates).toContainEqual(expect.objectContaining({
        name: "note",
        title: "Sales notes",
        uriTemplate: "note://{id}",
        description: expect.stringContaining("note://{id}"),
        mimeType: "text/plain",
      }));

      const completion = await client.complete({
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: id.slice(0, 8) },
      });
      expect(completion.completion.values).toContain(id);

      await client.callTool({ name: "delete_note", arguments: { id } });
    });
  });

  it("exposes prompts/list and prompts/get for summarize_notes with original arguments and messages", async () => {
    await withStep03(async (client) => {
      const prompts = await client.listPrompts();
      expect(prompts.prompts).toContainEqual(expect.objectContaining({
        name: "summarize_notes",
        title: "Summarize my notes",
        description: expect.stringContaining("Prepare a short digest"),
      }));

      const plain = await client.getPrompt({ name: "summarize_notes" });
      expect(plain.description).toBe("Summarize the week's sales notes");
      expect(plain.messages).toHaveLength(1);
      expect(plain.messages[0]?.role).toBe("user");
      const plainText = textFrom(plain.messages.map((m) => m.content.type === "text" ? { type: "text", text: m.content.text } : { type: m.content.type }));
      expect(plainText).toBe("Summarize this week's sales notes. Use list_notes to find the notes, then attach each relevant note:// resource with resources/read so you work from the exact text. Group by customer and list any follow-ups with dates.");

      const tagged = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "price" } });
      const taggedText = textFrom(tagged.messages.map((m) => m.content.type === "text" ? { type: "text", text: m.content.text } : { type: m.content.type }));
      expect(taggedText).toBe('Summarize this week\'s sales notes that contain "price". Use list_notes to find the notes, then attach each relevant note:// resource with resources/read so you work from the exact text. Group by customer and list any follow-ups with dates.');
    });
  });

  it("preserves all Step 01, Step 02 and Step 04 tools alongside Step 03 primitives", async () => {
    await withStep03(async (client) => {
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
    });
  });
});
