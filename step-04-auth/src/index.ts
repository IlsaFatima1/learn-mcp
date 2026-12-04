import "./zod-init";
import {
  AuthInfo,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth } from "./auth";
import { getTenantContext, type TenantContext } from "./tenant";
import { AUTH_SCHEMA_SQL } from "./schema";
import { handleConsent, handleSignIn, handleSignUp } from "./oauth-pages";

let schemaReady = false;

async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  const row = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).first();
  if (!row) {
    await env.DB.exec(AUTH_SCHEMA_SQL);
  }
  schemaReady = true;
}

type Note = { id: string; text: string; createdAt: string };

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

function noteKey(tenant: TenantContext, id: string): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:${id}`;
}

function notePrefix(tenant: TenantContext): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

function noteUri(id: string): string {
  return `note://${id}`;
}

async function readNote(tenant: TenantContext, id: string): Promise<Note | undefined> {
  const raw = await env.NOTES.get(noteKey(tenant, id));
  return raw ? (JSON.parse(raw) as Note) : undefined;
}

async function listNotes(tenant: TenantContext, limit: number): Promise<Note[]> {
  const listed = await env.NOTES.list({ prefix: notePrefix(tenant), limit });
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

export function createServer(tenant: TenantContext, notifier?: ServerNotifier): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "1.0.0" },
    {
      instructions:
        "Stockroom's unified sales assistant. Use greet and get_time, signed-in per-user Notes tools, note:// resources and summarize_notes; admins can list company members.",
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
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

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the signed-in user's most recently created notes. Use when the user asks what notes exist.",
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
        const listed = await env.NOTES.list({ prefix: notePrefix(tenant), limit });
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
        "Read one of the signed-in user's notes by its id. Use list_notes first if you do not have an id.",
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
        const note = await readNote(tenant, id);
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
        "Save a short note for the signed-in user, such as a call recap. Use when the user asks to remember, record or add a note.",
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
        await env.NOTES.put(noteKey(tenant, note.id), JSON.stringify(note));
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
        "Permanently delete one of the signed-in user's notes by its id. Use when the user explicitly asks to remove a note.",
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
        const note = await readNote(tenant, id);
        if (!note) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Use list_notes to see valid note ids.`,
          );
        }
        await env.NOTES.delete(noteKey(tenant, id));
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

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the members of the signed-in user's company with their roles. Admins only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can list members. Ask your company admin instead.",
        );
      }
      try {
        const result = await env.DB.prepare(
          "SELECT m.userId, m.role, u.name, u.email FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt ASC",
        )
          .bind(tenant.orgId)
          .all<{ userId: string; role: string; name: string; email: string }>();

        const members = (result.results ?? []).map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${members.length} member(s) in your company.`,
            },
          ],
          structuredContent: { members },
        };
      } catch (error) {
        return toolError(
          `Could not list company members: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => ({
        resources: (await listNotes(tenant, 50)).map((note) => ({
          uri: noteUri(note.id),
          name: `Note ${note.id}`,
          description: `Sales note created ${note.createdAt}.`,
          mimeType: "text/plain",
        })),
      }),
      complete: {
        id: async (value) =>
          (await listNotes(tenant, 50))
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
      const note = await readNote(tenant, parsed.data);
      if (!note) {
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

type Handlers = {
  auth: ReturnType<typeof createAuth>["auth"];
  resourceUrl: string;
  authBasePath: string;
  mcpHandler: ReturnType<typeof createMcpHandler>;
  protectedHandler: (request: Request) => Promise<Response>;
};

async function getHandlers(): Promise<Handlers> {
  await ensureSchema();
  const { auth: authInstance, resourceUrl } = createAuth();
  const mcpHandler = createMcpHandler(
    async (ctx: any) => {
      const authInfo = ctx.authInfo as AuthInfo | undefined;
      const userId = String(authInfo?.extra?.userId ?? authInfo?.clientId ?? "");
      const email = authInfo?.extra?.email as string | undefined;
      if (!userId) {
        throw new Error("Missing authenticated user.");
      }
      const tenant = await getTenantContext(userId, email);
      return createServer(tenant, mcpHandler.notify);
    },
    {
      route: "/mcp",
      legacy: "reject",
      onerror(error) {
        console.error("[learn-mcp-step-04] MCP request failed:", error);
      },
    },
  );

  const authContext = await authInstance.$context;
  // authContext.baseURL already includes the Better Auth base path (e.g. /api/auth).
  // Passing it again as /api/auth/api/auth breaks JWT issuer verification for MCP tokens.
  const issuerUrl = authContext.baseURL?.replace(/\/$/, "") ?? "";
  const authBasePath = issuerUrl ? new URL(issuerUrl).pathname.replace(/\/$/, "") || "" : "/api/auth";

  const protectedHandler = requireMcpAuth(
    authInstance,
    async (request, accessTokenClaims) => {
      const token = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
      const authInfo: AuthInfo = {
        token,
        clientId: String(accessTokenClaims.azp ?? accessTokenClaims.client_id ?? "unknown"),
        scopes: String(accessTokenClaims.scope ?? "")
          .split(/\s+/)
          .filter(Boolean),
        expiresAt: typeof accessTokenClaims.exp === "number" ? accessTokenClaims.exp : undefined,
        extra: {
          userId: String(accessTokenClaims.sub),
          email: accessTokenClaims.email,
        },
      };
      return mcpHandler.fetch(request, { authInfo });
    },
    {
      resource: resourceUrl,
      issuer: issuerUrl,
      requiredScopes: ["mcp:read"],
    },
  );

  return { auth: authInstance, resourceUrl, authBasePath, mcpHandler, protectedHandler };
}

/** Force a fresh interactive login + consent for every new OAuth authorization flow. */
export async function handleOAuthAuthorize(
  request: Request,
  auth: { handler: (request: Request) => Promise<Response> },
  authBasePath = "/api/auth",
): Promise<Response> {
  const url = new URL(request.url);
  const basePath = authBasePath.replace(/\/$/, "");
  const authorizePath = `${basePath}/oauth2/authorize`;

  if (url.pathname !== authorizePath) return auth.handler(request);

  // This is a new authorization flow, not an individual already-authenticated
  // MCP request. Strip existing session cookies so Better Auth cannot silently
  // reuse a browser login, and require explicit fresh consent; never silently
  // reuse stored oauthConsent. We don't rely on weakening prompt=none; Stockroom
  // requires interaction here. `oauth2Authorize` will redirect to login first
  // because no session is present, then `prompt=consent` forces consent.
  url.searchParams.set("prompt", "consent");

  const forced = new Request(url.toString(), request);
  // Existing login cookies must not skip the login screen. `oauth2Continue`
  // receives cookies set by our sign-in/sign-up endpoints afterwards.
  forced.headers.delete("cookie");
  return auth.handler(forced);
}

function configErrorResponse(error: unknown): Response | null {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("is not configured for this Worker")) return null;
  return new Response(JSON.stringify({ error: "server_misconfigured", message }), {
    status: 500,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env, ctx) {
    try {
      await ensureSchema();
      const { auth, protectedHandler, authBasePath } = await getHandlers();
      const url = new URL(request.url);
      if (url.pathname === "/mcp") {
        return protectedHandler(request);
      }
      if (url.pathname === "/sign-in") {
        return handleSignIn(request, auth);
      }
      if (url.pathname === "/sign-up") {
        return handleSignUp(request, auth);
      }
      if (url.pathname === "/consent") {
        return handleConsent(request, auth);
      }
      return handleOAuthAuthorize(request, auth, authBasePath);
    } catch (error) {
      const configError = configErrorResponse(error);
      if (configError) return configError;
      throw error;
    }
  },
} satisfies ExportedHandler;
