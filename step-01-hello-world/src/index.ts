import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/** A friendly, recoverable tool result for failures we can describe to the model. */
function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/** Intl throws for unknown zone names, so validate before formatting. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a fresh server for one request. It is deliberately a factory: the Worker
 * must keep no per-request state in module scope (MCP 2026-07-28 is stateless).
 */
function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "1.0.0" },
    {
      instructions:
        "Stockroom's minimal sales assistant. Use greet to greet a person by name, and get_time to report the current time.",
      capabilities: { tools: { listChanged: false } },
    },
  );

  server.registerTool(
    "greet",
    {
      description:
        "Greet a person by name. Use when the user asks for a greeting or asks you to say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("Name of the person to greet."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      try {
        const greeting = `Hello, ${name}! Welcome to Stockroom's sales assistant.`;
        return {
          content: [{ type: "text" as const, text: greeting }],
          structuredContent: { greeting },
        };
      } catch (error) {
        return toolError(
          `Could not greet ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time. Use when the user asks what time it is, optionally in a named IANA time zone such as 'Europe/London'.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .refine(
            isValidTimeZone,
            "Use a valid IANA time zone, for example 'UTC' or 'Europe/London'.",
          )
          .optional()
          .describe("IANA time zone name. Defaults to UTC when omitted."),
      }),
      outputSchema: z.object({ timezone: z.string(), time: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const resolvedTimeZone = timezone ?? "UTC";
      try {
        const time = new Intl.DateTimeFormat("en-GB", {
          timeZone: resolvedTimeZone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
        return {
          content: [
            {
              type: "text" as const,
              text: `Current time in ${resolvedTimeZone}: ${time}`,
            },
          ],
          structuredContent: { timezone: resolvedTimeZone, time },
        };
      } catch (error) {
        return toolError(
          `Could not read the time for ${resolvedTimeZone}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  return server;
}

// Created once at module level; the handler calls createServer() for every request.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  onerror(error) {
    console.error("[learn-mcp-step-01] MCP request failed:", error);
  },
});

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler;
