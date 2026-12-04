import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const BASE_URL = "http://localhost:8787";
const ISSUER = `${BASE_URL}/api/auth`;
const RESOURCE = `${BASE_URL}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";

const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

let bearerToken = "";

/** Sign a real OAuth access token verified by `requireMcpAuth` against D1 JWKS. */
async function makeBearerToken(opts: { userId: string; email: string; kid: string; privateKey: CryptoKey }): Promise<string> {
  return new SignJWT({
    sub: opts.userId,
    azp: "regression-client",
    client_id: "regression-client",
    scope: "openid profile mcp:read",
    email: opts.email,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: opts.kid })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(opts.privateKey);
}

async function ensureSchema(): Promise<void> {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
}

async function seedTenantAndKey(): Promise<void> {
  await ensureSchema();
  const now = new Date().toISOString();
  const userId = "reg-user";
  const orgId = "reg-org";

  // Re-seed idempotently so repeated/concurrent runs do not collide.
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, "Reg Org", `company-${orgId}`, now),
    env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").bind(userId, "Reg", "reg@example.com", 1, now, now),
    env.DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`member-${userId}`, orgId, userId, "admin", now),
  ]);

  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const pubJwk = await exportJWK(publicKey);
  const kid = `reg-kid-${crypto.randomUUID()}`;

  // Better Auth stores public JWK JSON; `getJwks` verification only needs the
  // public key. privateKey is required by schema but not read for verification.
  await env.DB.prepare("INSERT INTO jwks (id, publicKey, privateKey, createdAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(kid, JSON.stringify(pubJwk), "unused-in-regression", now, "EdDSA", "Ed25519")
    .run();

  bearerToken = await makeBearerToken({ userId, email: "reg@example.com", kid, privateKey });
}

type McpResult = { status: number; ok: boolean; error?: unknown; result?: unknown };

async function mcp(
  method: string,
  params: Record<string, unknown> = {},
  opts: { token?: string; id?: number; name?: string } = {},
): Promise<McpResult> {
  const token = opts.token ?? bearerToken;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    host: "localhost:8787",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (opts.name !== undefined) headers["mcp-name"] = opts.name;

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new IncomingRequest(`${BASE_URL}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: opts.id ?? 1, method, params: { ...params, _meta: META } }),
    }),
    env,
    ctx,
  );
  const raw = await response.text();
  await waitOnExecutionContext(ctx);

  let body: { result?: unknown; error?: unknown } = {};
  if (raw.length > 0) {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      // Streamable HTTP can return SSE; take the JSON from `data:` lines.
      const dataLine = raw.split("\n").filter((line: string) => line.startsWith("data:")).pop();
      body = dataLine ? JSON.parse(dataLine.slice(5).trim()) : {};
    } else {
      body = JSON.parse(raw);
    }
  }

  return { status: response.status, ok: response.status === 200 && body.error === undefined, error: body.error, result: body.result };
}

beforeAll(async () => {
  await seedTenantAndKey();
});

describe("regression: authenticated MCP listing under Cloudflare Workers request lifecycle", () => {
  // Original production failure: authenticated `resources/list` -> Better Auth
  // JWT `getAllKeys` -> shared Kysely/D1 `ConnectionMutex.obtainLock`, a promise
  // created by a request that has since ended. Each request must load JWKS
  // in-request with no shared in-flight promise.

  it("authenticated resources/list returns 200 with a resources array", async () => {
    const res = await mcp("resources/list", {}, { id: 1 });
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(Array.isArray((res.result as { resources?: unknown[] })?.resources)).toBe(true);
  });

  it("authenticated tools/list returns 200", async () => {
    const res = await mcp("tools/list", {}, { id: 2 });
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(Array.isArray((res.result as { tools?: unknown[] })?.tools)).toBe(true);
  });

  it("authenticated prompts/list returns 200", async () => {
    const res = await mcp("prompts/list", {}, { id: 3 });
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(Array.isArray((res.result as { prompts?: unknown[] })?.prompts)).toBe(true);
  });

  it("authenticated resources/list works on repeated requests", async () => {
    const first = await mcp("resources/list", {}, { id: 10 });
    expect(first.ok).toBe(true);
    // Repeated requests, not just one: shared module state must not poison later calls.
    for (let i = 0; i < 5; i++) {
      const next = await mcp("resources/list", {}, { id: 11 + i });
      expect(next.status).toBe(200);
      expect(next.error).toBeUndefined();
    }
  });

  it("authenticated lists work concurrently (no promise shared across requests)", async () => {
    const requests = [
      mcp("resources/list", {}, { id: 100 }),
      mcp("resources/list", {}, { id: 101 }),
      mcp("tools/list", {}, { id: 102 }),
      mcp("prompts/list", {}, { id: 103 }),
      mcp("resources/list", {}, { id: 104 }),
      mcp("tools/list", {}, { id: 105 }),
    ];
    const results = await Promise.all(requests);
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.error).toBeUndefined();
    }
  });

  it("authenticated resource reading returns the note after listing", async () => {
    const text = "Follow up with Karachi Foods next Monday.";
    const created = await mcp("tools/call", { name: "create_note", arguments: { text } }, { id: 200, name: "create_note" });
    expect(created.ok).toBe(true);
    const id = (created.result as { structuredContent?: { note?: { id?: string } } })?.structuredContent?.note?.id;
    expect(id).toBeTruthy();
    const uri = `note://${id}`;

    const listed = await mcp("resources/list", {}, { id: 201 });
    expect(listed.ok).toBe(true);
    expect(JSON.stringify((listed.result as { resources?: unknown[] })?.resources ?? [])).toContain(uri);

    const read = await mcp("resources/read", { uri }, { id: 202, name: uri });
    expect(read.status).toBe(200);
    expect(read.error).toBeUndefined();
    const contents = (read.result as { contents?: Array<{ text?: string; uri?: string }> })?.contents ?? [];
    expect(contents[0]?.uri).toBe(uri);
    expect(contents[0]?.text).toBe(text);

    // Clean up the note we created so test state does not accumulate.
    await mcp("tools/call", { name: "delete_note", arguments: { id } }, { id: 203, name: "delete_note" });
  });
});
