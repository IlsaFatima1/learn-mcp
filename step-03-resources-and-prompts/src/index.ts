import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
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

function noteUri(id: string): string {
  return `note://${id}`;
}

async function readNote(id: string): Promise<Note | undefined> {
  const raw = await env.NOTES.get(noteKey(id));
  return raw ? (JSON.parse(raw) as Note) : undefined;
}

async function listNotes(limit: number): Promise<Note[]> {
  const listed = await env.NOTES.list({ limit });
  const candidates = await Promise.all(
    listed.keys.map(async (key) => {
      const raw = await env.NOTES.get(key.name);
      return raw ? (JSON.parse(raw) as Note) : undefined;
    }),
  );
  const notes = candidates.filter((note): note is Note => note !== undefined);
  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return notes;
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
function createServer(notifier?: ServerNotifier): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-03", version: "1.0.0" },
    {
      instructions:
        "Stockroom's notes tools for sales reps. Tools create and delete notes; notes are also readable as note:// resources, and users can run the summarize_notes prompt.",
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );

  // The model chooses tools. These are the only primitives with side effects.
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
        // A subscriber on this handler's bus learns the note list has changed.
        notifier?.resourcesChanged();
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
        notifier?.resourcesChanged();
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

  // The app or user chooses resources. The template covers every note id, and
  // its list callback makes all notes discoverable through resources/list.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => ({
        resources: (await listNotes(50)).map((note) => ({
          uri: noteUri(note.id),
          name: `Note ${note.id}`,
          description: `Sales note created ${note.createdAt}.`,
          mimeType: "text/plain",
        })),
      }),
      complete: {
        id: async (value) =>
          (await listNotes(50))
            .map((note) => note.id)
            .filter((id) => id.startsWith(value)),
      },
    }),
    {
      title: "Sales notes",
      description:
        "A sales rep's account note, addressable as note://{id}. Attach it to a chat to give the model the exact text.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = variables.id;
      const id = Array.isArray(rawId) ? rawId[0] : rawId;
      const parsed = noteIdSchema.safeParse(id);
      if (!parsed.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid note id in resource URI ${uri.href}.`,
        );
      }
      const note = await readNote(parsed.data);
      if (!note) {
        // The spec requires -32602 for a missing resource, never empty contents.
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Note resource ${uri.href} was not found. Use resources/list for valid URIs.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: note.text,
          },
        ],
      };
    },
  );

  // The user chooses prompts. This template tells the model to use the notes
  // tools and the note:// resources rather than guessing from memory.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Prepare a short digest of the sales rep's notes. Optionally limit it to notes mentioning a tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Only include notes containing this word. Omit for all notes."),
      }),
    },
    ({ tag }) => ({
      description: "Summarize the week's sales notes",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: tag
              ? `Summarize this week's sales notes that contain "${tag}". Use list_notes to find the notes, then attach each relevant note:// resource with resources/read so you work from the exact text. Group by customer and list any follow-ups with dates.`
              : `Summarize this week's sales notes. Use list_notes to find the notes, then attach each relevant note:// resource with resources/read so you work from the exact text. Group by customer and list any follow-ups with dates.`,
          },
        },
      ],
    }),
  );

  return server;
}

// One handler for the Worker's lifetime; the factory rebuilds the server per
// request. `notify` publishes list-changed events to open listen streams.
const mcpHandler = createMcpHandler(() => createServer(mcpHandler.notify), {
  route: "/mcp",
  onerror(error) {
    console.error("[learn-mcp-step-03] MCP request failed:", error);
  },
});

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler;
