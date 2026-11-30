import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type Note = { id: string; text: string; createdAt: string };

// Tight schemas are guardrails: invalid calls fail before a tool runs.
const noteIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Use an id returned by create_note or list_notes.");

const noteSchema = z.object({
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
});

function noteKey(id: string): string {
  return `note:${id}`;
}

async function readNote(id: string): Promise<Note | undefined> {
  const raw = await env.NOTES.get(noteKey(id));
  return raw ? (JSON.parse(raw) as Note) : undefined;
}

/** A friendly, recoverable tool result for failures we can describe to the model. */
function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Build a fresh server for one request. KV holds the notes because any copy of
 * the Worker must be able to read them; no note is kept in module scope.
 */
function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-02", version: "1.0.0" },
    {
      instructions:
        "Stockroom's notes tools for sales reps. Use list_notes to discover notes and get_note to read one by id.",
      capabilities: { tools: { listChanged: false } },
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the most recently created notes. Use when the user asks what notes exist or wants to find one; use get_note when a note id is already known.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum notes to return (1-50, default 20)."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSchema),
        count: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      try {
        const listed = await env.NOTES.list({ limit });
        const candidates = await Promise.all(
          listed.keys.map(async (key) => {
            const raw = await env.NOTES.get(key.name);
            return raw ? (JSON.parse(raw) as Note) : undefined;
          }),
        );
        const notes = candidates.filter((note): note is Note => note !== undefined);
        notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        return {
          content: [
            {
              type: "text" as const,
              text: notes.length
                ? `Found ${notes.length} note(s).`
                : "No notes yet. Use create_note to add one.",
            },
          ],
          structuredContent: {
            notes,
            count: notes.length,
            truncated: listed.list_complete === false,
          },
        };
      } catch (error) {
        return toolError(
          `Could not list notes: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Read one note by its id. Use when the user asks for a specific note; use list_notes first if you do not have an id.",
      inputSchema: z.object({
        id: noteIdSchema.describe("Id returned by create_note or list_notes."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const note = await readNote(id);
        if (!note) {
          return toolError(
            `Note "${id}" was not found. Use list_notes to see valid note ids.`,
          );
        }
        return {
          content: [{ type: "text" as const, text: `Note ${id}: ${note.text}` }],
          structuredContent: { note },
        };
      } catch (error) {
        return toolError(
          `Could not read note ${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a short note from a sales rep, such as a call recap. Use when the user asks to remember, record or add a note.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(1000)
          .describe(
            "The note text, e.g. 'Called Ali at Karachi Foods; wants a price list on Friday.'",
          ),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ text }) => {
      try {
        const note: Note = {
          id: crypto.randomUUID(),
          text,
          createdAt: new Date().toISOString(),
        };
        await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
        return {
          content: [
            { type: "text" as const, text: `Created note ${note.id}: ${text}` },
          ],
          structuredContent: { note },
        };
      } catch (error) {
        return toolError(
          `Could not create the note: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its id. Use when the user explicitly asks to remove a note.",
      inputSchema: z.object({
        id: noteIdSchema.describe("Id of the note to delete."),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const note = await readNote(id);
        if (!note) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Use list_notes to see valid note ids.`,
          );
        }
        await env.NOTES.delete(noteKey(id));
        return {
          content: [{ type: "text" as const, text: `Deleted note ${id}.` }],
          structuredContent: { id, deleted: true },
        };
      } catch (error) {
        return toolError(
          `Could not delete note ${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  return server;
}

// Created once at module level; a fresh MCP server is built for every request.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  onerror(error) {
    console.error("[learn-mcp-step-02] MCP request failed:", error);
  },
});

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler;
