import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { AUTH_SCHEMA_SQL } from "../src/schema";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

// RFC 7636 S256 test vector
const CODE_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CODE_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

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

function formRequest(url: string, fields: Record<string, string>, cookie?: string): Request<unknown, IncomingRequestCfProperties> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookie) headers.cookie = cookie;
  return new IncomingRequest(url, { method: "POST", headers, body: new URLSearchParams(fields).toString() });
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

async function registerClient(name: string) {
  const reg = await fetchWorker(new IncomingRequest("http://localhost:8787/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: ["http://127.0.0.1:6274/oauth/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  }));
  expect([200, 201]).toContain(reg.status);
  return (await reg.json()) as { client_id: string };
}

function buildAuthorizeUrl(clientId: string, state: string) {
  const authUrl = new URL("http://localhost:8787/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:6274/oauth/callback");
  authUrl.searchParams.set("scope", "openid profile mcp:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", CODE_CHALLENGE);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost:8787/mcp");
  return authUrl;
}

describe("Step 04 OAuth flow regression audit", () => {
  it("new user: authorize -> sign-in -> create account -> consent -> code -> token exchange", async () => {
    await ensureSchema();
    const client = await registerClient(`reg-${crypto.randomUUID()}`);
    const state = `new-user-${crypto.randomUUID()}`;
    const email = `new-user-${crypto.randomUUID()}@example.com`;
    const password = "password12345";

    // 1. New connection/authorization flow redirects to sign-in, not consent.
    const authorize = await fetchWorker(new IncomingRequest(buildAuthorizeUrl(client.client_id, state).toString(), {
      method: "GET",
      redirect: "manual",
    }));
    expect([302, 303]).toContain(authorize.status);
    const loginLocation = authorize.headers.get("location") ?? "";
    expect(loginLocation).toContain("/sign-in");
    expect(loginLocation).not.toContain("/consent");
    const loginUrl = new URL(loginLocation, "http://localhost:8787");
    const oauthQuery = loginUrl.searchParams.toString();
    expect(oauthQuery).toContain("sig=");
    expect(oauthQuery).toContain("client_id=" + encodeURIComponent(client.client_id));
    expect(oauthQuery).toContain("state=" + encodeURIComponent(state));
    expect(oauthQuery).toContain("code_challenge=" + encodeURIComponent(CODE_CHALLENGE));
    expect(oauthQuery).toContain("redirect_uri=");

    // 2. Sign-in page exposes Create Account link preserving oauth_query.
    const signInPage = await fetchWorker(new IncomingRequest(loginUrl.toString(), { method: "GET" }));
    expect(signInPage.status).toBe(200);
    const signInHtml = await signInPage.text();
    expect(signInHtml).toContain("Create account");
    expect(signInHtml).toContain("oauth_query");

    // 3. Create account preserves oauth_query and continues OAuth flow.
    const signUp = await fetchWorker(formRequest("http://localhost:8787/sign-up", {
      oauth_query: oauthQuery,
      name: "New OAuth User",
      email,
      password,
      confirmPassword: password,
    }));
    expect([302, 303]).toContain(signUp.status);
    const consentLocation = signUp.headers.get("location") ?? "";
    expect(consentLocation).toContain("/consent");
    const signUpCookie = cookieHeaderFromSetCookies(getSetCookies(signUp));
    expect(signUpCookie).toBeTruthy();

    // 4. Consent screen appears with client/scope/redirect/resource.
    const consentUrl = new URL(consentLocation, "http://localhost:8787");
    const consentPage = await fetchWorker(new IncomingRequest(consentUrl.toString(), {
      method: "GET",
      headers: { cookie: signUpCookie },
    }));
    expect(consentPage.status).toBe(200);
    const consentHtml = await consentPage.text();
    expect(consentHtml).toContain("Consent");
    expect(consentHtml).toContain(client.client_id);
    expect(consentHtml).toContain("Allow");
    expect(consentHtml).toContain("Deny");

    // 5. Accept returns valid authorization code with original state/redirect.
    const allow = await fetchWorker(formRequest("http://localhost:8787/consent", {
      oauth_query: consentUrl.searchParams.toString(),
      accept: "true",
      scope: "openid profile mcp:read",
    }, signUpCookie));
    expect([302, 303]).toContain(allow.status);
    const callbackLocation = allow.headers.get("location") ?? "";
    expect(callbackLocation).toContain("127.0.0.1:6274/oauth/callback");
    expect(callbackLocation).toContain("code=");
    expect(callbackLocation).toContain(`state=${encodeURIComponent(state)}`);
    const code = new URL(callbackLocation).searchParams.get("code");
    expect(code).toBeTruthy();

    // 6. Token exchange succeeds; PKCE and client_id/redirect preserved.
    const tokenRes = await fetchWorker(new IncomingRequest("http://localhost:8787/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: "http://127.0.0.1:6274/oauth/callback",
        client_id: client.client_id,
        code_verifier: CODE_VERIFIER,
        resource: "http://localhost:8787/mcp",
      }).toString(),
    }));
    expect(tokenRes.status).toBe(200);
    const tokenBody = await tokenRes.json() as Record<string, unknown>;
    expect(typeof tokenBody.access_token).toBe("string");
    expect((tokenBody.access_token as string).length).toBeGreaterThan(10);
  });

  it("existing user reconnect requires fresh sign-in and fresh consent; deny returns access_denied", async () => {
    await ensureSchema();
    const email = `existing-${crypto.randomUUID()}@example.com`;
    const password = "password12345";

    // Create user and get browser session cookie.
    const signup = await fetchWorker(formRequest("http://localhost:8787/api/auth/sign-up/email", {
      email, password, name: "Existing User",
    }));
    expect([200, 201]).toContain(signup.status);
    const browserCookie = cookieHeaderFromSetCookies(getSetCookies(signup));

    const client = await registerClient(`existing-${crypto.randomUUID()}`);

    // First authorization: even with browser cookie, must sign in again.
    const first = await fetchWorker(new IncomingRequest(buildAuthorizeUrl(client.client_id, `s1-${crypto.randomUUID()}`).toString(), {
      method: "GET",
      headers: { cookie: browserCookie },
      redirect: "manual",
    }));
    expect([302, 303]).toContain(first.status);
    const firstLogin = first.headers.get("location") ?? "";
    expect(firstLogin).toContain("/sign-in");
    expect(firstLogin).not.toContain("/consent");

    // Complete first flow.
    const firstSignIn = await fetchWorker(formRequest("http://localhost:8787/sign-in", {
      oauth_query: new URL(firstLogin, "http://localhost:8787").searchParams.toString(),
      email,
      password,
    }, browserCookie));
    expect([302, 303]).toContain(firstSignIn.status);
    const firstConsentLoc = firstSignIn.headers.get("location") ?? "";
    expect(firstConsentLoc).toContain("/consent");
    const firstCookie = cookieHeaderFromSetCookies(getSetCookies(firstSignIn), browserCookie);
    const firstAllow = await fetchWorker(formRequest("http://localhost:8787/consent", {
      oauth_query: new URL(firstConsentLoc, "http://localhost:8787").searchParams.toString(),
      accept: "true",
      scope: "openid profile mcp:read",
    }, firstCookie));
    expect([302, 303]).toContain(firstAllow.status);
    expect(firstAllow.headers.get("location") ?? "").toContain("code=");

    // Reconnect/new authorization flow: must sign in again, not silently reuse session/consent.
    const secondState = `s2-${crypto.randomUUID()}`;
    const second = await fetchWorker(new IncomingRequest(buildAuthorizeUrl(client.client_id, secondState).toString(), {
      method: "GET",
      headers: { cookie: firstCookie },
      redirect: "manual",
    }));
    expect([302, 303]).toContain(second.status);
    const secondLogin = second.headers.get("location") ?? "";
    expect(secondLogin).toContain("/sign-in");
    expect(secondLogin).not.toContain("/consent");

    // Sign in again; consent must be requested again.
    const secondSignIn = await fetchWorker(formRequest("http://localhost:8787/sign-in", {
      oauth_query: new URL(secondLogin, "http://localhost:8787").searchParams.toString(),
      email,
      password,
    }, firstCookie));
    expect([302, 303]).toContain(secondSignIn.status);
    const secondConsentLoc = secondSignIn.headers.get("location") ?? "";
    expect(secondConsentLoc).toContain("/consent");
    const secondCookie = cookieHeaderFromSetCookies(getSetCookies(secondSignIn), firstCookie);

    // Deny returns access_denied to client redirect with state preserved.
    const deny = await fetchWorker(formRequest("http://localhost:8787/consent", {
      oauth_query: new URL(secondConsentLoc, "http://localhost:8787").searchParams.toString(),
      accept: "false",
      scope: "openid profile mcp:read",
    }, secondCookie));
    expect([302, 303]).toContain(deny.status);
    const denyLocation = deny.headers.get("location") ?? "";
    expect(denyLocation).toContain("127.0.0.1:6274/oauth/callback");
    expect(denyLocation).toContain("error=access_denied");
    expect(denyLocation).toContain(`state=${encodeURIComponent(secondState)}`);
  });

  it("authorize cookie stripping does not affect normal MCP auth or token validation", async () => {
    await ensureSchema();
    // Unauthenticated MCP requests still get 401 with OAuth challenge, not 500.
    const mcp = await fetchWorker(new IncomingRequest("http://localhost:8787/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    }));
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate") ?? "").toContain("Bearer");
  });
});