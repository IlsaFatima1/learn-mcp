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

  let authInstance: any;

  authInstance = betterAuth({
    baseURL: baseUrl,
    secret,
    trustedOrigins: [baseUrl, "http://localhost:8787", "http://127.0.0.1:8787"],
    emailAndPassword: { enabled: true },
    database: {
      db: new Kysely<any>({ dialect: new D1Dialect({ database: env.DB }) }),
      type: "sqlite",
    },
    disabledPaths: ["/token"],
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        // Better Auth's default JWKS adapter reads through one shared Kysely/D1
        // connection. On Cloudflare Workers, an in-flight findMany promise must
        // never be shared across request boundaries. Read JWKS directly from D1
        // inside this request and await it before token verification completes.
        adapter: {
          getJwks: async (): Promise<Jwk[] | null | undefined> => {
            const result = await env.DB.prepare(
              "SELECT id, publicKey, privateKey, createdAt, expiresAt, alg, crv FROM jwks",
            ).all<JwksRow>();

            return (result.results ?? []).map((row): Jwk => ({
              id: row.id,
              publicKey: row.publicKey,
              privateKey: row.privateKey,
              createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
              expiresAt:
                row.expiresAt == null
                  ? undefined
                  : row.expiresAt instanceof Date
                    ? row.expiresAt
                    : new Date(row.expiresAt),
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
        scopes: ["openid", "profile", "mcp:read"],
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
