import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth } from "../src/auth";
import { AUTH_SCHEMA_SQL } from "../src/schema";

const BASE_URL = "http://localhost:8787";
const ISSUER = `${BASE_URL}/api/auth`;
const RESOURCE = `${BASE_URL}/mcp`;

async function ensureSchema(): Promise<void> {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
}

beforeAll(async () => {
  await ensureSchema();
});

/**
 * Original production failure (Step 04 `resources/list`, HTTP 500):
 *   Kysely `ConnectionMutex.obtainLock`
 *   <- Better Auth JWT adapter `getAllKeys`
 *   <- `jwtPlugin.endpoints.getJwks`
 * on a SHARED Kysely/D1 adapter, awaiting an in-flight `findMany` promise
 * created by a request that has since ended.
 *
 * Fix: a custom JWT `adapter.getJwks` reads `jwks` from D1 directly inside the
 * current request and awaits it, and Better Auth is then told no `jwksCacheKey`
 * is shared (`readJwksInProcess` only sets `jwksCacheKey` when no custom
 * `getJwks` exists), so no in-flight `findMany` promise is shared across
 * requests. Authentication/JWT verification is unchanged.
 */
describe("regression: JWKS getAllKeys no longer uses shared Kysely findMany", () => {
  it("authenticated request succeeds even when shared-adapter findMany for jwks would fail cross-request", async () => {
    const now = new Date().toISOString();
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    const pubJwk = await exportJWK(publicKey);
    const kid = `kid-${crypto.randomUUID()}`;

    await env.DB.prepare("INSERT INTO jwks (id, publicKey, privateKey, createdAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(kid, JSON.stringify(pubJwk), "unused", now, "EdDSA", "Ed25519")
      .run();

    const token = await new SignJWT({ sub: "u", azp: "c", scope: "mcp:read" })
      .setProtectedHeader({ alg: "EdDSA", kid })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    const { auth } = createAuth();
    const ctx = await auth.$context;
    const adapter = ctx.adapter;

    // Simulate the production failure mode for the ORIGINAL path only: if
    // `getAllKeys` still routed `findMany({ model: "jwks" })` through the shared
    // Kysely adapter, it would throw this cross-request error. Our custom
    // in-request `getJwks` must not touch it.
    const findManySpy = vi.spyOn(adapter, "findMany").mockImplementation(async (query: unknown) => {
      const model = (query as { model?: string } | undefined)?.model;
      if (model === "jwks") {
        throw new Error(
          "This promise was created by a request that has since ended, so it can never settle.",
        );
      }
      return [];
    });

    let handlerCalled = false;
    const protectedHandler = requireMcpAuth(
      auth,
      async () => {
        handlerCalled = true;
        return new Response("ok", { status: 200 });
      },
      { resource: RESOURCE, issuer: ISSUER, requiredScopes: ["mcp:read"] },
    );

    const request = new Request(`${RESOURCE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
    });

    const response = await protectedHandler(request);

    expect(response.status).toBe(200);
    expect(handlerCalled).toBe(true);
    // The original failing call is never made.
    expect(findManySpy.mock.calls.some((call) => (call[0] as { model?: string })?.model === "jwks")).toBe(false);

    findManySpy.mockRestore();
  });
});
