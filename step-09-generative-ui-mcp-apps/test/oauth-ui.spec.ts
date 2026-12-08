import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { makeSignature } from "better-auth/crypto";
import worker from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";
import { readOAuthQuery } from "../src/oauth-ui";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

async function fetchWorker(request: Request<unknown, IncomingRequestCfProperties>): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function ensureSchema() {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
}

const SIGNED_QUERY_ISSUED_AT_PARAM = "ba_iat";
const POST_LOGIN_CLEARED_PARAM = "ba_pl";
const SIGNED_QUERY_PARAMETER_NAME_PARAM = "ba_param";
const TEST_SECRET = "test-secret-for-step-04-only-not-production";

function canonicalizeOAuthQueryParams(params: URLSearchParams): URLSearchParams {
  const canonicalParams = new URLSearchParams();
  const entries = [...params.entries()].sort(([keyA, valueA], [keyB, valueB]) => {
    if (keyA < keyB) return -1;
    if (keyA > keyB) return 1;
    if (valueA < valueB) return -1;
    if (valueA > valueB) return 1;
    return 0;
  });
  for (const [key, value] of entries) canonicalParams.append(key, value);
  return canonicalParams;
}

function setSignedOAuthQueryParameterNames(params: URLSearchParams): void {
  params.delete(SIGNED_QUERY_PARAMETER_NAME_PARAM);
  const signedParameterNames = [...new Set([...params.keys(), SIGNED_QUERY_PARAMETER_NAME_PARAM])].sort();
  for (const parameterName of signedParameterNames) params.append(SIGNED_QUERY_PARAMETER_NAME_PARAM, parameterName);
}

async function createSignedOAuthQuery(overrides: Record<string, string> = {}): Promise<string> {
  const issuedAt = Date.now();
  const exp = Math.floor(issuedAt / 1000) + 600;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: "test-client-id",
    redirect_uri: "http://127.0.0.1:6274/oauth/callback",
    scope: "openid profile mcp:read",
    state: "test-state",
    resource: "http://localhost:8787/mcp",
    exp: String(exp),
    [SIGNED_QUERY_ISSUED_AT_PARAM]: String(issuedAt),
    ...overrides,
  });
  params.delete("sig");
  params.delete(POST_LOGIN_CLEARED_PARAM);
  setSignedOAuthQueryParameterNames(params);
  const signature = await makeSignature(canonicalizeOAuthQueryParams(params).toString(), TEST_SECRET);
  params.set("sig", signature);
  return params.toString();
}

function formRequest(url: string, fields: Record<string, string>, cookie?: string): Request<unknown, IncomingRequestCfProperties> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookie) headers.cookie = cookie;
  return new IncomingRequest(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieHeaderFromSetCookies(setCookies: string[], existing = ""): string {
  const cookies = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    cookies.set(eq >= 0 ? trimmed.slice(0, eq) : trimmed, trimmed);
  }
  for (const sc of setCookies) {
    const first = sc.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    cookies.set(eq >= 0 ? first.slice(0, eq) : first, first);
  }
  return [...cookies.values()].join("; ");
}

async function createAuthForTest() {
  const { createAuth } = await import("../src/auth");
  return createAuth().auth;
}

describe("Step 04 OAuth UI routes", () => {
  it("1. Valid signed query passes verification", async () => {
    await ensureSchema();
    const auth = await createAuthForTest();
    const oauthQuery = await createSignedOAuthQuery();
    const req = new IncomingRequest(`http://localhost:8787/consent?oauth_query=${encodeURIComponent(oauthQuery)}`);
    const result = await readOAuthQuery(req, auth);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.oauthQuery).toBe(oauthQuery);
      expect(result.params.get("client_id")).toBe("test-client-id");
      expect(result.params.get("sig")).toBeTruthy();
      expect(result.params.get("ba_param")).toBeTruthy();
    }
  });

  it("2. Modified query is rejected", async () => {
    await ensureSchema();
    const auth = await createAuthForTest();
    const oauthQuery = await createSignedOAuthQuery();
    const params = new URLSearchParams(oauthQuery);
    params.set("scope", "openid profile mcp:read admin"); // tamper
    const tampered = params.toString();
    const req = new IncomingRequest(`http://localhost:8787/consent?oauth_query=${encodeURIComponent(tampered)}`);
    const result = await readOAuthQuery(req, auth);
    expect(result.ok).toBe(false);
  });

  it("3. Missing signature is rejected", async () => {
    await ensureSchema();
    const auth = await createAuthForTest();
    const oauthQuery = await createSignedOAuthQuery();
    const params = new URLSearchParams(oauthQuery);
    params.delete("sig");
    const missingSig = params.toString();
    const req = new IncomingRequest(`http://localhost:8787/consent?oauth_query=${encodeURIComponent(missingSig)}`);
    const result = await readOAuthQuery(req, auth);
    expect(result.ok).toBe(false);
  });

  it("4. Sign-in preserves the signed query", async () => {
    await ensureSchema();
    const oauthQuery = await createSignedOAuthQuery({ state: `preserve-${crypto.randomUUID()}` });
    const res = await fetchWorker(
      new IncomingRequest(`http://localhost:8787/sign-in?oauth_query=${encodeURIComponent(oauthQuery)}`, { method: "GET" }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="oauth_query"');
    // The exact signed query should be preserved in the hidden field value.
    expect(html).toContain(oauthQuery.replace(/&/g, "&amp;").replace(/"/g, "&quot;"));
  });

  it("GET /sign-in returns 200", async () => {
    await ensureSchema();
    const res = await fetchWorker(new IncomingRequest("http://localhost:8787/sign-in", { method: "GET" }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in");
    expect(html).toContain("Create account");
    expect(html.toLowerCase()).not.toContain("google");
  });

  it("GET /sign-up returns 200 and preserves oauth_query", async () => {
    await ensureSchema();
    const oauthQuery = await createSignedOAuthQuery();
    const res = await fetchWorker(
      new IncomingRequest(`http://localhost:8787/sign-up?oauth_query=${encodeURIComponent(oauthQuery)}`, { method: "GET" }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Create account");
    expect(html).toContain("Full name");
    expect(html).toContain("Confirm password");
    expect(html).toContain('name="oauth_query"');
    expect(html.toLowerCase()).not.toContain("google");
  });

  it("POST /sign-up validates required fields, email, password rules, and matching passwords", async () => {
    await ensureSchema();
    const oauthQuery = await createSignedOAuthQuery();

    const missing = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery, name: "", email: "", password: "", confirmPassword: "",
    }));
    expect(missing.status).toBe(200);
    expect(await missing.text()).toContain("All fields are required");

    const badEmail = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery, name: "Test User", email: "bad-email", password: "password123", confirmPassword: "password123",
    }));
    expect(await badEmail.text()).toContain("valid email address");

    const shortPw = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery, name: "Test User", email: "test@example.com", password: "short", confirmPassword: "short",
    }));
    expect(await shortPw.text()).toContain("at least 8 characters");

    const mismatch = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery, name: "Test User", email: "test@example.com", password: "password123", confirmPassword: "password456",
    }));
    expect(await mismatch.text()).toContain("Passwords do not match");
  });

  it("POST /sign-up registers a new user, preserves oauth_query, and attempts OAuth continuation", async () => {
    await ensureSchema();
    const oauthQuery = await createSignedOAuthQuery({ state: `state-${crypto.randomUUID()}` });
    const email = `new-${crypto.randomUUID()}@example.com`;

    const res = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery,
      name: "New User",
      email,
      password: "password123",
      confirmPassword: "password123",
    }));

    expect([200, 303]).toContain(res.status);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.length).toBeGreaterThan(0);

    const user = await env.DB.prepare("SELECT id, email, name FROM user WHERE email = ?").bind(email).first<{ id: string; email: string; name: string }>();
    expect(user?.email).toBe(email);
    expect(user?.name).toBe("New User");

    if (res.status === 303) {
      const location = res.headers.get("location") ?? "";
      expect(location.length).toBeGreaterThan(0);
      expect(location).not.toContain("dashboard");
    }
  });

  it("POST /sign-in signs in an existing user and preserves OAuth continuation path", async () => {
    await ensureSchema();
    const email = `existing-${crypto.randomUUID()}@example.com`;
    const password = "password123";

    const signup = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      name: "Existing User",
      email,
      password,
      confirmPassword: password,
    }));
    expect([200, 303]).toContain(signup.status);

    const oauthQuery = await createSignedOAuthQuery({ state: `state-${crypto.randomUUID()}` });
    const res = await fetchWorker(formRequest("http://localhost:8787/sign-in", {
      oauth_query: oauthQuery,
      email,
      password,
    }));

    expect([200, 303]).toContain(res.status);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.length).toBeGreaterThan(0);
    if (res.status === 303) {
      const location = res.headers.get("location") ?? "";
      expect(location.length).toBeGreaterThan(0);
      expect(location).not.toContain("dashboard");
    }
  });

  it("GET /consent returns expected page when given a valid signed OAuth query", async () => {
    await ensureSchema();
    const oauthQuery = await createSignedOAuthQuery();
    const res = await fetchWorker(
      new IncomingRequest(`http://localhost:8787/consent?oauth_query=${encodeURIComponent(oauthQuery)}`, { method: "GET" }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Consent");
    expect(html).toContain("test-client-id");
    expect(html).toContain("Allow");
    expect(html).toContain("Deny");
  });

  it("GET /consent rejects missing or tampered OAuth query", async () => {
    await ensureSchema();

    const missing = await fetchWorker(new IncomingRequest("http://localhost:8787/consent", { method: "GET" }));
    expect(missing.status).toBe(400);

    const tampered = await fetchWorker(
      new IncomingRequest("http://localhost:8787/consent?oauth_query=" + encodeURIComponent("response_type=code&client_id=x&sig=invalid"), { method: "GET" }),
    );
    expect(tampered.status).toBe(400);
  });

  it("POST /consent rejects tampered OAuth query", async () => {
    await ensureSchema();

    const res = await fetchWorker(
      new IncomingRequest("http://localhost:8787/consent", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ accept: "true", oauth_query: "response_type=code&client_id=x&sig=invalid" }).toString(),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("5. Allow completes consent", async () => {
    await ensureSchema();
    // Full OAuth flow through real Better Auth endpoints.
    const email = `allow-${crypto.randomUUID()}@example.com`;
    const password = "password12345";

    // Register user
    const signup = await fetchWorker(formRequest("http://localhost:8787/api/auth/sign-up/email", {
      email, password, name: "Allow User",
    }));
    expect([200, 201]).toContain(signup.status);
    let cookie = cookieHeaderFromSetCookies(getSetCookies(signup));

    // Register OAuth client
    const reg = await fetchWorker(new IncomingRequest("http://localhost:8787/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: ["http://127.0.0.1:6274/oauth/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }));
    expect([200, 201]).toContain(reg.status);
    const client = await reg.json() as { client_id: string };
    expect(client.client_id).toBeTruthy();

    // Start authorize - fresh login is required even with an existing browser session.
    const authUrl = new URL("http://localhost:8787/api/auth/oauth2/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:6274/oauth/callback");
    authUrl.searchParams.set("scope", "openid profile mcp:read");
    authUrl.searchParams.set("state", "allow-state");
    authUrl.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "http://localhost:8787/mcp");

    const authorize = await fetchWorker(new IncomingRequest(authUrl.toString(), {
      method: "GET",
      headers: { cookie },
      redirect: "manual",
    }));
    expect([302, 303]).toContain(authorize.status);
    const loginLocation = authorize.headers.get("location") ?? "";
    expect(loginLocation).toContain("/sign-in");
    expect(loginLocation).not.toContain("/consent");
    const loginUrl = new URL(loginLocation, "http://localhost:8787");
    const signedQuery = loginUrl.searchParams.toString();
    expect(signedQuery.length).toBeGreaterThan(0);

    // Sign in again for this new authorization flow; then consent is still required.
    const signIn = await fetchWorker(formRequest("http://localhost:8787/sign-in", {
      oauth_query: signedQuery,
      email,
      password,
    }, cookie));
    expect([302, 303]).toContain(signIn.status);
    const consentLocation = signIn.headers.get("location") ?? "";
    expect(consentLocation).toContain("/consent");
    const consentUrl = new URL(consentLocation, "http://localhost:8787");
    const oauthQuery = consentUrl.searchParams.toString();
    expect(oauthQuery.length).toBeGreaterThan(0);
    const signInCookie = cookieHeaderFromSetCookies(getSetCookies(signIn), cookie);

    // GET consent page
    const consentPage = await fetchWorker(new IncomingRequest(consentUrl.toString(), {
      method: "GET",
      headers: { cookie: signInCookie },
    }));
    expect(consentPage.status).toBe(200);

    // POST Allow
    const allow = await fetchWorker(formRequest("http://localhost:8787/consent", {
      oauth_query: oauthQuery,
      accept: "true",
      scope: "openid profile mcp:read",
    }, signInCookie));
    expect([302, 303]).toContain(allow.status);
    const allowLocation = allow.headers.get("location") ?? "";
    expect(allowLocation).toContain("code=");
    expect(allowLocation).toContain("127.0.0.1:6274/oauth/callback");
  });

  it("6. Deny returns access_denied to the MCP client", async () => {
    await ensureSchema();
    const email = `deny-${crypto.randomUUID()}@example.com`;
    const password = "password12345";

    const signup = await fetchWorker(formRequest("http://localhost:8787/api/auth/sign-up/email", {
      email, password, name: "Deny User",
    }));
    expect([200, 201]).toContain(signup.status);
    const cookie = cookieHeaderFromSetCookies(getSetCookies(signup));

    const reg = await fetchWorker(new IncomingRequest("http://localhost:8787/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client Deny",
        redirect_uris: ["http://127.0.0.1:6274/oauth/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }));
    expect([200, 201]).toContain(reg.status);
    const client = await reg.json() as { client_id: string };

    const authUrl = new URL("http://localhost:8787/api/auth/oauth2/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:6274/oauth/callback");
    authUrl.searchParams.set("scope", "openid profile mcp:read");
    authUrl.searchParams.set("state", "deny-state");
    authUrl.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "http://localhost:8787/mcp");

    // Fresh authorization flow requires sign-in again even with existing browser cookie.
    const authorize = await fetchWorker(new IncomingRequest(authUrl.toString(), {
      method: "GET",
      headers: { cookie },
      redirect: "manual",
    }));
    expect([302, 303]).toContain(authorize.status);
    const loginLocation = authorize.headers.get("location") ?? "";
    expect(loginLocation).toContain("/sign-in");
    const signIn = await fetchWorker(formRequest("http://localhost:8787/sign-in", {
      oauth_query: new URL(loginLocation, "http://localhost:8787").searchParams.toString(),
      email,
      password,
    }, cookie));
    expect([302, 303]).toContain(signIn.status);
    const consentLocation = signIn.headers.get("location") ?? "";
    expect(consentLocation).toContain("/consent");
    const signInCookie = cookieHeaderFromSetCookies(getSetCookies(signIn), cookie);

    const deny = await fetchWorker(formRequest("http://localhost:8787/consent", {
      oauth_query: new URL(consentLocation, "http://localhost:8787").searchParams.toString(),
      accept: "false",
      scope: "openid profile mcp:read",
    }, signInCookie));
    expect([302, 303]).toContain(deny.status);
    const denyLocation = deny.headers.get("location") ?? "";
    expect(denyLocation).toContain("error=access_denied");
    expect(denyLocation).toContain("state=deny-state");
    expect(denyLocation).toContain("127.0.0.1:6274/oauth/callback");
  });
});
