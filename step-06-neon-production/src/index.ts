import "./zod-init";
import { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth } from "./auth";
import { getTenantContext, type TenantContext } from "./tenant";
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
    { name: "learn-mcp-step-06", version: "1.0.0" },
    {
      instructions:
        "Stockroom's signed-in sales tools. Business data comes from Neon Postgres. Every query is scoped to the signed-in user's company. No arbitrary SQL is accepted.",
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
        const rows = await answerBusinessQuestion(question, tenant.orgId);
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
        const comparison = await compareDesigns(question, tenant.orgId);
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
        const result = await listOrders(tenant.orgId, input);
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
        const result = await getSalesSummary(tenant.orgId, by);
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
        const order = await createOrder(tenant.orgId, input);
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
          role: row.role,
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
      const userId = String(authInfo?.extra?.userId ?? authInfo?.clientId ?? "");
      const email = authInfo?.extra?.email as string | undefined;
      if (!userId) {
        throw new Error("Missing authenticated user.");
      }
      const tenant = await getTenantContext(userId, email);
      return createServer(tenant);
    },
    {
      route: "/mcp",
      legacy: "reject",
      onerror(error) {
        console.error("[learn-mcp-step-06] MCP request failed:", safeErrorMessage(error));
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


