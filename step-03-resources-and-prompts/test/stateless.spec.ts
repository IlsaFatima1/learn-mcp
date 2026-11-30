import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

type ResultLike = {
  isError?: boolean;
  content: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

function textFrom(content: ResultLike["content"]): string {
  return content
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n");
}

function noteFrom(result: ResultLike): { id: string; text: string } {
  const structured = result.structuredContent as
    | { note?: { id?: string; text?: string } }
    | undefined;
  if (!structured?.note?.id || !structured.note.text) {
    throw new Error(`Missing structured note: ${JSON.stringify(result.structuredContent)}`);
  }
  return { id: structured.note.id, text: structured.note.text };
}

async function createNote(client: Client, text: string): Promise<{ id: string; text: string }> {
  const result = await client.callTool({
    name: "create_note",
    arguments: { text },
  });
  expect(result.isError).not.toBe(true);
  return noteFrom(result);
}

/** Drive the real Worker export in-process, one MCP client per request. */
async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const ctx = createExecutionContext();
  const client = new Client(
    { name: "step-03-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("http://test.local/mcp"),
    {
      fetch: (url, init) =>
        worker.fetch(
          new IncomingRequest(
            url,
            init as ConstructorParameters<typeof IncomingRequest>[1],
          ),
          env,
          ctx,
        ),
    },
  );

  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await client.close();
    await waitOnExecutionContext(ctx);
  }
}

describe("learn-mcp-step-03 notes tools", () => {
  it("advertises exactly the four notes tools", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "list_notes",
        "get_note",
        "create_note",
        "delete_note",
      ]);
    });
  });

  it("keeps 20 concurrent create_note calls independent", async () => {
    const texts = Array.from(
      { length: 20 },
      (_, index) => `Concurrent note ${String(index + 1).padStart(2, "0")}`,
    );

    const created = await Promise.all(
      texts.map((text) => withClient((client) => createNote(client, text))),
    );

    expect(new Set(created.map((note) => note.id)).size).toBe(20);
    created.forEach((note, index) => expect(note.text).toBe(texts[index]));
  });

  it("creates, reads, lists and deletes a note, with a recoverable not-found error", async () => {
    await withClient(async (client) => {
      const created = await createNote(client, "Called Ali; wants a price list.");

      const read = await client.callTool({
        name: "get_note",
        arguments: { id: created.id },
      });
      expect(noteFrom(read).text).toBe(created.text);

      const listed = await client.callTool({
        name: "list_notes",
        arguments: { limit: 50 },
      });
      const notes = (listed.structuredContent as { notes: Array<{ id: string }> })
        .notes;
      expect(notes.map((note) => note.id)).toContain(created.id);

      const deleted = await client.callTool({
        name: "delete_note",
        arguments: { id: created.id },
      });
      expect((deleted.structuredContent as { deleted: boolean }).deleted).toBe(true);

      const missing = await client.callTool({
        name: "get_note",
        arguments: { id: created.id },
      });
      expect(missing.isError).toBe(true);
      expect(textFrom(missing.content)).toContain("list_notes");
    });
  });
});

describe("learn-mcp-step-03 resources", () => {
  it("advertises the note://{id} resource template", async () => {
    await withClient(async (client) => {
      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ uriTemplate: "note://{id}", name: "note" }),
        ]),
      );
    });
  });

  it("lists notes as note:// resources after creation", async () => {
    await withClient(async (client) => {
      const created = await createNote(client, "Price list promised on Friday.");
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toContain(
        `note://${created.id}`,
      );
    });
  });

  it("reads a note's exact text from its resource URI", async () => {
    await withClient(async (client) => {
      const text = "Follow up with Karachi Foods next Monday.";
      const created = await createNote(client, text);
      const uri = `note://${created.id}`;

      const result = await client.readResource({ uri });
      expect(result.contents).toHaveLength(1);
      const content = result.contents[0];
      expect(content?.uri).toBe(uri);
      if (!content || !("text" in content)) {
        throw new Error("Expected a text resource, not a blob.");
      }
      expect(content.text).toBe(text);
    });
  });

  it("rejects a resource URI for a missing note", async () => {
    await withClient(async (client) => {
      await expect(
        client.readResource({ uri: "note://does-not-exist" }),
      ).rejects.toThrow(/not found/i);
    });
  });

  it("notifies a listening client when a note is created", async () => {
    await withClient(async (client) => {
      let notify: () => void = () => {};
      const notified = new Promise<void>((resolve) => {
        notify = resolve;
      });
      client.setNotificationHandler(
        "notifications/resources/list_changed",
        () => notify(),
      );
      await client.listen({ resourcesListChanged: true });

      await createNote(client, "A note created while a client is listening.");
      await notified;
    });
  });
});

describe("learn-mcp-step-03 prompt", () => {
  it("advertises summarize_notes with an optional tag argument", async () => {
    await withClient(async (client) => {
      const { prompts } = await client.listPrompts();
      expect(prompts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "summarize_notes",
            arguments: expect.arrayContaining([
              expect.objectContaining({ name: "tag", required: false }),
            ]),
          }),
        ]),
      );
    });
  });

  it("builds messages that direct the model to notes tools and resources", async () => {
    await withClient(async (client) => {
      const result = await client.getPrompt({ name: "summarize_notes" });
      const text = textFrom(
        result.messages.map((message) =>
          message.content.type === "text"
            ? { type: "text", text: message.content.text }
            : { type: message.content.type },
        ),
      );
      expect(text).toContain("list_notes");
      expect(text).toContain("resources/read");
      expect(text).toContain("note://");
    });
  });

  it("includes the tag when the user supplies it", async () => {
    await withClient(async (client) => {
      const result = await client.getPrompt({
        name: "summarize_notes",
        arguments: { tag: "Karachi" },
      });
      const text = textFrom(
        result.messages.map((message) =>
          message.content.type === "text"
            ? { type: "text", text: message.content.text }
            : { type: message.content.type },
        ),
      );
      expect(text).toContain("Karachi");
    });
  });
});
