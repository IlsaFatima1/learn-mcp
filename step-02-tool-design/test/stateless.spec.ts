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

/** Drive the real Worker export in-process, one MCP client per request. */
async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const ctx = createExecutionContext();
  const client = new Client(
    { name: "step-02-test-client", version: "1.0.0" },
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

describe("learn-mcp-step-02 notes tools", () => {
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
      texts.map((text) =>
        withClient(async (client) => {
          const result = await client.callTool({
            name: "create_note",
            arguments: { text },
          });
          expect(result.isError).not.toBe(true);
          return noteFrom(result);
        }),
      ),
    );

    expect(new Set(created.map((note) => note.id)).size).toBe(20);
    created.forEach((note, index) => expect(note.text).toBe(texts[index]));
  });

  it("creates, reads, lists and deletes a note, with a recoverable not-found error", async () => {
    await withClient(async (client) => {
      const created = noteFrom(
        await client.callTool({
          name: "create_note",
          arguments: { text: "Called Ali at Karachi Foods; wants a price list." },
        }),
      );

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
