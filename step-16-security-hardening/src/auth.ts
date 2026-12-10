import { betterAuth } from "better-auth";
import { jwt, type Jwk } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { env } from "cloudflare:workers";

type JwksRow = {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: string | Date;
  expiresAt?: string | Date | null;
  alg?: string | null;
  crv?: string | null;
};

function requireEnv(name: "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL" | "MCP_RESOURCE_URL"): string {
  const value = (env as unknown as Record<string, unknown>)[name];
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new Error(
    `${name} is not configured for this Worker. Set it before connecting: npx wrangler secret put ${name} --name <worker-name>. ` +
      "For shared-D1 steps, BETTER_AUTH_SECRET must match the other learn-mcp-step workers using the same auth database.",
  );
}

export function createAuth(): { auth: any; resourceUrl: string } {
  const baseUrl = requireEnv("BETTER_AUTH_URL");
  const resourceUrl = requireEnv("MCP_RESOURCE_URL");
  const secret = requireEnv("BETTER_AUTH_SECRET");

  // Localhost is trusted only while developing against a local base URL; a
  // deployed Worker must not accept browser requests from a localhost origin.
  const isLocalBaseUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(baseUrl);
  const trustedOrigins = isLocalBaseUrl ? [baseUrl, "http://localhost:8787", "http://127.0.0.1:8787"] : [baseUrl];

  let authInstance: any;

  authInstance = betterAuth({
    baseURL: baseUrl,
    secret,
    trustedOrigins,
    emailAndPassword: { enabled: true },
    database: {
      db: new Kysely<any>({ dialect: new D1Dialect({ database: env.DB }) }),
      type: "sqlite",
    },
    
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        adapter: {
          async getJwks(): Promise<Jwk[]> {
            const rows = await env.DB.prepare(
              "SELECT id, publicKey, privateKey, createdAt, expiresAt, alg, crv FROM jwks",
            ).all<JwksRow>();
            return (rows.results ?? []).map((row) => ({
              id: row.id,
              publicKey: row.publicKey,
              privateKey: row.privateKey,
              createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
              expiresAt: row.expiresAt ? (row.expiresAt instanceof Date ? row.expiresAt : new Date(row.expiresAt)) : undefined,
              alg: (row.alg as Jwk["alg"] | null) ?? undefined,
              crv: (row.crv as Jwk["crv"] | null) ?? undefined,
            }));
          },
        },
      }),
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: true,
      }),
      mcp({
        resource: resourceUrl,
        loginPage: "/sign-in",
        consentPage: "/consent",
        // mcp:read is the baseline; mcp:write is required for every mutating
        // tool. Tool scope is checked again on every call (src/index.ts).
        scopes: ["openid", "profile", "mcp:read", "mcp:write"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user: { id: string; name?: string | null; email: string }) => {
            await authInstance.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `company-${user.id}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },
  });

  return { auth: authInstance, resourceUrl };
}
