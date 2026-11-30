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

// A correctly typed incoming Request, as recommended by the Workers test docs.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/** Read the plain text out of a tool result's content blocks. */
function textFrom(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n");
}

/**
 * Drive the real Worker export in-process. The URL is never dialled: the SDK's
 * HTTP transport hands each request to the Worker's fetch handler directly.
 */
async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const ctx = createExecutionContext();
  const client = new Client(
    { name: "step-01-test-client", version: "1.0.0" },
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

describe("learn-mcp-step-01", () => {
  it("lists both tools and returns a time for a named time zone", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["greet", "get_time"]);

      const result = await client.callTool({
        name: "get_time",
        arguments: { timezone: "UTC" },
      });
      const text = textFrom(result.content);
      expect(text).toContain("UTC");
      expect(text).toMatch(/\d{4}/);
    });
  });

  it("keeps 20 concurrent greet calls independent", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `Learner-${String(index + 1).padStart(2, "0")}`,
    );

    const greetings = await Promise.all(
      names.map((name) =>
        withClient(async (client) => {
          const result = await client.callTool({
            name: "greet",
            arguments: { name },
          });
          return textFrom(result.content);
        }),
      ),
    );

    greetings.forEach((greeting, index) => {
      expect(greeting).toContain(names[index]);
      expect(greeting).not.toContain(names[(index + 1) % names.length]);
    });
  });
});
