import "./zod-init";
import { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth } from "./auth";
import { ensureTenantSchema, getTenantContext, tenantKey, type TenantContext } from "./tenant";
import { AUTH_SCHEMA_SQL } from "./schema";
import { handleConsent, handleSignIn, handleSignUp } from "./oauth-pages";
import { BUSINESS_QUESTIONS, answerBusinessQuestion, compareDesigns, createOrder, describeSchema, getSalesSummary, listOrders } from "./sales";

let schemaReady = false;

async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  const row = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).first();
  if (!row) {
    await env.DB.exec(AUTH_SCHEMA_SQL);
  }
  await ensureTenantSchema();
  schemaReady = true;
}

const businessQuestionSchema = z.enum(BUSINESS_QUESTIONS);

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/postgres(ql)?:\/\/[^\s"']+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/password=[^\s&"']+/gi, "password=[REDACTED]")
    .replace(/pwd=[^\s&"']+/gi, "pwd=[REDACTED]");
}

export function createServer(tenant: TenantContext): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-07", version: "1.0.0" },
    {
      instructions:
        "Stockroom's signed-in multi-tenant sales tools. Business data comes from Neon Postgres, routed per company tier. Every query is scoped to the signed-in user's company. No arbitrary SQL is accepted.",
      capabilities: {
        tools: { listChanged: false },
      },
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Read the Neon sales schema: tables, columns, primary keys and foreign keys. Use before writing a business question or explaining 1NF, 2NF and 3NF. No SQL input is accepted.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            tableSchema: z.string(),
            tableName: z.string(),
            columns: z.array(z.record(z.string(), z.unknown())),
          }),
        ),
        keys: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const schema = await describeSchema();
        return {
          content: [{ type: "text" as const, text: `Found ${schema.tables.length} table(s) and ${schema.keys.length} key constraint(s).` }],
          structuredContent: schema,
        };
      } catch (error) {
        return toolError(`Could not describe schema: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten named sales questions using fixed, parameterized SQL scoped to the signed-in user's company. Never accepts arbitrary SQL. Questions: monthly_revenue, top_products, best_customers, category_revenue, average_order_value, orders_by_city, product_sales_trend, recent_orders, repeat_customers, customer_lifetime_value.",
      inputSchema: z.object({
        question: businessQuestionSchema.describe("One of ten named business questions. No SQL can be passed."),
      }),
      outputSchema: z.object({
        question: businessQuestionSchema,
        org_id: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ question }) => {
      try {
        const rows = await answerBusinessQuestion(question, tenant);
        return {
          content: [{ type: "text" as const, text: `Answered ${question} for ${rows.length} row(s).` }],
          structuredContent: { question, org_id: tenant.orgId, rows },
        };
      } catch (error) {
        return toolError(`Could not answer ${question}: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs normalized sales",
      description:
        "Run one named question against staging.flat_sales and the normalized 3NF tables, scoped to the signed-in user's company, and report differences and anomalies. No arbitrary SQL.",
      inputSchema: z.object({
        question: businessQuestionSchema.describe("One of ten named business questions. No SQL can be passed."),
      }),
      outputSchema: z.object({
        question: businessQuestionSchema,
        org_id: z.string(),
        flat: z.array(z.record(z.string(), z.unknown())),
        normalized: z.array(z.record(z.string(), z.unknown())),
        differences: z.array(z.string()),
        anomalies: z.array(z.string()),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ question }) => {
      try {
        const comparison = await compareDesigns(question, tenant);
        return {
          content: [
            {
              type: "text" as const,
              text: `Compared flat and normalized ${question}. ${comparison.differences.length} difference(s); ${comparison.anomalies.length} anomaly note(s).`,
            },
          ],
          structuredContent: {
            question: comparison.question,
            org_id: comparison.orgId,
            flat: comparison.flat,
            normalized: comparison.normalized,
            differences: comparison.differences,
            anomalies: comparison.anomalies,
          },
        };
      } catch (error) {
        return toolError(`Could not compare designs for ${question}: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Page through orders for the signed-in user's company. Supports filters and cursor pagination. Never returns another company's rows.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("Page size, 1-50."),
        cursor: z.string().min(1).optional().describe("Opaque cursor from a previous response."),
        dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive start date YYYY-MM-DD."),
        dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive end date YYYY-MM-DD."),
        customerId: z.string().min(1).optional().describe("Filter by customer id."),
        productId: z.string().min(1).optional().describe("Filter to orders containing this product."),
      }),
      outputSchema: z.object({
        orders: z.array(z.record(z.string(), z.unknown())),
        nextCursor: z.string().nullable(),
        limit: z.number().int(),
      }),
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        const result = await listOrders(tenant, input);
        return {
          content: [{ type: "text" as const, text: `Returned ${result.orders.length} order(s)${result.nextCursor ? " with more pages" : ""}.` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(`Could not list orders: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Summarize sales totals for the signed-in user's company by month, product, or customer. Returns compact aggregates, not raw rows.",
      inputSchema: z.object({
        by: z.enum(["month", "product", "customer"]).describe("Aggregation dimension."),
      }),
      outputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ by }) => {
      try {
        const result = await getSalesSummary(tenant, by);
        return {
          content: [{ type: "text" as const, text: `Sales summary by ${by}: ${result.rows.length} row(s).` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(`Could not summarize sales: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Create an order and its items for the signed-in user's company. Validates input, copies current product prices into unit_price, and runs in one transaction.",
      inputSchema: z.object({
        order_number: z.string().min(1).max(64).describe("Human order number, e.g. ORD-1001."),
        customer_id: z.string().min(1).describe("Customer id in the same company."),
        order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD; defaults to today."),
        order_status: z.enum(["pending", "paid", "shipped", "cancelled"]).optional().describe("Order status."),
        items: z.array(z.object({
          product_id: z.string().min(1).describe("Product id in the same company."),
          quantity: z.number().int().min(1).max(1000).describe("Quantity ordered."),
        })).min(1).max(20).describe("Order line items."),
      }),
      outputSchema: z.object({
        order: z.record(z.string(), z.unknown()),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const order = await createOrder(tenant, input);
        return {
          content: [{ type: "text" as const, text: `Created order ${String(order.order_number ?? order.order_id ?? "")}.` }],
          structuredContent: { order },
        };
      } catch (error) {
        return toolError(`Could not create order: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List companies the signed-in user belongs to. The current token is bound to one company; to work in another company, reconnect and choose that company. No tool changes the company a token speaks for.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({
          orgId: z.string(),
          name: z.string(),
          role: z.string(),
          tier: z.string(),
          isCurrent: z.boolean(),
        })),
        reconnectRequiredToSwitch: z.boolean(),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const result = await env.DB.prepare(
          `SELECT o.id as orgId, o.name, m.role,
                  COALESCE(t.tier, 'shared') as tier
           FROM member m
           JOIN organization o ON o.id = m.organizationId
           LEFT JOIN tenants t ON t.org_id = o.id
           WHERE m.userId = ?
           ORDER BY o.createdAt ASC`,
        ).bind(tenant.userId).all<{ orgId: string; name: string; role: string; tier: string }>();
        const companies = (result.results ?? []).map((r) => ({
          orgId: r.orgId,
          name: r.name,
          role: r.role === "owner" ? "admin" : r.role,
          tier: r.tier,
          isCurrent: r.orgId === tenant.orgId,
        }));
        return {
          content: [{ type: "text" as const, text: `You belong to ${companies.length} company(ies). Reconnect to work in another company.` }],
          structuredContent: { companies, reconnectRequiredToSwitch: true },
        };
      } catch (error) {
        return toolError(`Could not list companies: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Read the signed-in user's company settings. Settings are scoped to the current company only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStart: z.number().int(),
        salesThreshold: z.number(),
        source: z.string(),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const key = tenantKey(tenant, "settings");
        const kv = (env as { SETTINGS_KV?: KVNamespace }).SETTINGS_KV;
        if (kv) {
          const cached = await kv.get(key, "json") as any;
          if (cached && cached.orgId === tenant.orgId) {
            return {
              content: [{ type: "text" as const, text: `Company settings loaded (cached).` }],
              structuredContent: { ...cached, source: "cache" },
            };
          }
        }
        const row = await env.DB.prepare(
          "SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = ?",
        ).bind(tenant.orgId).first<{ currency: string; fiscal_year_start: number; sales_threshold: number }>();
        const settings = {
          orgId: tenant.orgId,
          currency: row?.currency ?? "USD",
          fiscalYearStart: row?.fiscal_year_start ?? 1,
          salesThreshold: Number(row?.sales_threshold ?? 0),
        };
        if (kv) await kv.put(key, JSON.stringify(settings), { expirationTtl: 300 });
        return {
          content: [{ type: "text" as const, text: `Company settings loaded.` }],
          structuredContent: { ...settings, source: "database" },
        };
      } catch (error) {
        return toolError(`Could not get company settings: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description: "Update company settings for the current company. Admins only. Clears the company settings cache.",
      inputSchema: z.object({
        currency: z.string().min(3).max(3).optional().describe("3-letter currency code, e.g. USD."),
        fiscalYearStart: z.number().int().min(1).max(12).optional().describe("Month number 1-12."),
        salesThreshold: z.number().min(0).optional().describe("Sales threshold amount."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStart: z.number().int(),
        salesThreshold: z.number(),
        updated: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      if (tenant.role !== "admin") {
        return toolError("Forbidden: only company admins can update company settings.");
      }
      try {
        const existing = await env.DB.prepare(
          "SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = ?",
        ).bind(tenant.orgId).first<{ currency: string; fiscal_year_start: number; sales_threshold: number }>();
        const next = {
          currency: input.currency ?? existing?.currency ?? "USD",
          fiscalYearStart: input.fiscalYearStart ?? existing?.fiscal_year_start ?? 1,
          salesThreshold: input.salesThreshold ?? Number(existing?.sales_threshold ?? 0),
        };
        await env.DB.prepare(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'))
           ON CONFLICT(org_id) DO UPDATE SET currency=excluded.currency, fiscal_year_start=excluded.fiscal_year_start, sales_threshold=excluded.sales_threshold, updated_at=datetime('now')`,
        ).bind(tenant.orgId, next.currency, next.fiscalYearStart, next.salesThreshold).run();
        const kv = (env as { SETTINGS_KV?: KVNamespace }).SETTINGS_KV;
        if (kv) await kv.delete(tenantKey(tenant, "settings"));
        return {
          content: [{ type: "text" as const, text: `Company settings updated.` }],
          structuredContent: { orgId: tenant.orgId, ...next, updated: true },
        };
      } catch (error) {
        return toolError(`Could not update company settings: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite member",
      description: "Invite a person to the current company by email. Admins only. Creates an invitation record in the shared auth database.",
      inputSchema: z.object({
        email: z.string().email().describe("Email address to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Role for the invited person."),
      }),
      outputSchema: z.object({
        invitation: z.object({
          id: z.string(),
          email: z.string(),
          role: z.string(),
          status: z.string(),
          organizationId: z.string(),
        }),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (tenant.role !== "admin") {
        return toolError("Forbidden: only company admins can invite members.");
      }
      try {
        const id = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        ).bind(id, tenant.orgId, email.toLowerCase(), role, expiresAt, now, tenant.userId).run();
        const invitation = { id, email: email.toLowerCase(), role, status: "pending", organizationId: tenant.orgId };
        return {
          content: [{ type: "text" as const, text: `Invited ${email.toLowerCase()} as ${role}.` }],
          structuredContent: { invitation },
        };
      } catch (error) {
        return toolError(`Could not invite member: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove member",
      description: "Remove a member from the current company by email. Admins only. The removed member loses access on their next request.",
      inputSchema: z.object({
        email: z.string().email().describe("Email address of the member to remove."),
      }),
      outputSchema: z.object({
        removed: z.boolean(),
        email: z.string(),
        orgId: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      if (tenant.role !== "admin") {
        return toolError("Forbidden: only company admins can remove members.");
      }
      const normalizedEmail = email.toLowerCase();
      if (tenant.email && normalizedEmail === tenant.email.toLowerCase()) {
        return toolError("You cannot remove yourself with this tool.");
      }
      try {
        const member = await env.DB.prepare(
          `SELECT m.userId, u.email
           FROM member m JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND lower(u.email) = ?`,
        ).bind(tenant.orgId, normalizedEmail).first<{ userId: string; email: string }>();
        if (!member) {
          return toolError("Member not found in this company.");
        }
        await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(tenant.orgId, member.userId).run();
        return {
          content: [{ type: "text" as const, text: `Removed ${normalizedEmail} from the company. Access is revoked on next request.` }],
          structuredContent: { removed: true, email: normalizedEmail, orgId: tenant.orgId },
        };
      } catch (error) {
        return toolError(`Could not remove member: ${safeErrorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the members of the signed-in user's company with their roles. Admins only. This auth/tenant check remains in D1.",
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
      annotations: readOnlyAnnotations,
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolError("Forbidden: only company admins can list members. Ask your company admin instead.");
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
          role: row.role === "owner" ? "admin" : row.role,
        }));

        return {
          content: [{ type: "text" as const, text: `Found ${members.length} member(s) in your company.` }],
          structuredContent: { members },
        };
      } catch (error) {
        return toolError(`Could not list company members: ${safeErrorMessage(error)}`);
      }
    },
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
      const userId = String(authInfo?.extra?.userId ?? "");
      const email = authInfo?.extra?.email as string | undefined;
      const claims = (authInfo?.extra?.claims as Record<string, unknown> | undefined) ?? undefined;
      if (!userId) {
        throw new Error("Missing authenticated user.");
      }
      const tenant = await getTenantContext(userId, email, claims);
      return createServer(tenant);
    },
    {
      route: "/mcp",
      legacy: "reject",
      onerror(error) {
        console.error("[learn-mcp-step-07] MCP request failed:", safeErrorMessage(error));
      },
    },
  );

  const authContext = await authInstance.$context;
  // authContext.baseURL already includes Better Auth's /api/auth path.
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
          claims: accessTokenClaims as unknown as Record<string, unknown>,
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
  // reuse stored oauthConsent.
  url.searchParams.set("prompt", "consent");

  const forced = new Request(url.toString(), request);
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


