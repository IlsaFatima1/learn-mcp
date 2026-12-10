#!/usr/bin/env node
/**
 * Step 15 live verification against the deployed Worker.
 *
 * Runs a real OAuth authorization-code flow (sign-in + consent + PKCE) against
 * https://learn-mcp-step-15.stockroom-mcp.workers.dev, then calls the MCP
 * endpoint over HTTP: tools/list, events/list, events/poll and the
 * list_recent_events fallback.
 *
 * Secrets are never printed. Credentials come from environment variables:
 *   STEP15_TEST_EMAIL, STEP15_TEST_PASSWORD
 * Optional: STEP15_BASE_URL.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const BASE = (process.env.STEP15_BASE_URL || "https://learn-mcp-step-15.stockroom-mcp.workers.dev").replace(/\/$/, "");
const EMAIL = process.env.STEP15_TEST_EMAIL || "";
const PASSWORD = process.env.STEP15_TEST_PASSWORD || "";
const MCP_RESOURCE = `${BASE}/mcp`;

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function sha256(s) {
  return createHash("sha256").update(s).digest();
}
const checks = [];
function ok(name, pass, extra = {}) {
  checks.push({ name, pass: Boolean(pass), ...extra });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${Object.keys(extra).length ? "  " + JSON.stringify(extra) : ""}`);
}

class Jar {
  constructor() { this.m = new Map(); }
  addFrom(headers) {
    for (const c of headers.getSetCookie?.() ?? []) {
      const [kv] = c.split(";");
      const eq = kv.indexOf("=");
      if (eq > 0) this.m.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
  }
  header() { return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
}

async function json(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; }
}

function locationOf(res, body) {
  return res.headers.get("location") || (body && typeof body.url === "string" ? body.url : body?.redirectTo ?? null);
}

function decodeHtmlAttr(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

async function rpc(token, method, params, id) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    authorization: `Bearer ${token}`,
  };
  if (params?.name) headers["mcp-name"] = params.name;
  // The 2026-07-28 stateless MCP transport requires the per-request envelope.
  const envelope = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { "io.modelcontextprotocol/events": {} },
    },
    "io.modelcontextprotocol/clientInfo": { name: "step15-live-verify", version: "1" },
  };
  const body = { jsonrpc: "2.0", id, method, params: { ...(params ?? {}), _meta: { ...(params?._meta || {}), ...envelope } } };
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed;
  if (text.includes("data:")) {
    const line = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop();
    parsed = line ? JSON.parse(line) : { raw: text.slice(0, 300) };
  } else {
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 300) }; }
  }
  return { status: res.status, body: parsed, raw: text.slice(0, 400) };
}

async function main() {
  if (!EMAIL || !PASSWORD) throw new Error("Set STEP15_TEST_EMAIL and STEP15_TEST_PASSWORD.");

  // Metadata
  const prRes = await fetch(`${BASE}/.well-known/oauth-protected-resource`);
  const pr = await json(prRes);
  ok("protected resource metadata", prRes.status === 200 && pr.resource === MCP_RESOURCE, { resource: pr.resource });

  let asMeta = null;
  for (const path of ["/.well-known/oauth-authorization-server", "/api/auth/.well-known/oauth-authorization-server", "/api/auth/.well-known/openid-configuration"]) {
    const res = await fetch(BASE + path);
    const body = await json(res);
    if (res.status === 200 && body.token_endpoint) { asMeta = body; break; }
  }
  ok("authorization server metadata", Boolean(asMeta?.authorization_endpoint && asMeta?.token_endpoint), {
    hasRegistration: Boolean(asMeta?.registration_endpoint),
  });
  if (!asMeta) return;

  // Dynamic client registration
  let clientId = null;
  if (asMeta.registration_endpoint) {
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "step15-live-verify",
        redirect_uris: [`${BASE}/callback`],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const reg = await json(regRes);
    clientId = reg.client_id ?? null;
    ok("dynamic client registration", (regRes.status === 200 || regRes.status === 201) && Boolean(clientId), { status: regRes.status });
  }
  if (!clientId) return;

  // Authorize -> sign-in -> consent -> code
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(sha256(verifier));
  const state = b64url(randomBytes(16));
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", `${BASE}/callback`);
  authUrl.searchParams.set("scope", "openid profile mcp:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", MCP_RESOURCE);

  const jar = new Jar();
  let res = await fetch(authUrl.toString(), { headers: { accept: "application/json,text/html" }, redirect: "manual" });
  jar.addFrom(res.headers);
  let body = await json(res);
  let current = locationOf(res, body) ? new URL(locationOf(res, body), BASE) : null;
  let code = null;
  let hops = 0;
  while (current && hops < 15 && !code) {
    hops += 1;
    if (current.pathname === "/callback" && current.searchParams.get("code")) { code = current.searchParams.get("code"); break; }

    if (current.pathname === "/sign-in") {
      const page = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(page.headers);
      const html = await page.text();
      const match = html.match(/name="oauth_query"\s+value="([^"]+)"/);
      const oauthQuery = match ? decodeHtmlAttr(match[1]) : (current.searchParams.get("oauth_query") || current.search.slice(1));
      const form = new URLSearchParams({ email: EMAIL, password: PASSWORD, oauth_query: oauthQuery });
      const signIn = await fetch(`${BASE}/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE, accept: "text/html,application/json" },
        body: form.toString(),
        redirect: "manual",
      });
      jar.addFrom(signIn.headers);
      const signInBody = await json(signIn);
      const next = locationOf(signIn, signInBody);
      current = next ? new URL(next, BASE) : null;
      continue;
    }

    if (current.pathname === "/consent") {
      const page = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(page.headers);
      const html = await page.text();
      const match = html.match(/name="oauth_query"\s+value="([^"]+)"/);
      const oauthQuery = match ? decodeHtmlAttr(match[1]) : (current.searchParams.get("oauth_query") || "");
      const scopes = [...html.matchAll(/name="scope"\s+value="([^"]+)"/g)].map((m) => m[1]);
      const form = new URLSearchParams();
      form.set("oauth_query", oauthQuery);
      form.set("accept", "true");
      form.set("scope", (scopes.length ? scopes : ["openid", "profile", "mcp:read"]).join(" "));
      const consent = await fetch(`${BASE}/consent`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE, accept: "text/html,application/json" },
        body: form.toString(),
        redirect: "manual",
      });
      jar.addFrom(consent.headers);
      const consentBody = await json(consent);
      const next = locationOf(consent, consentBody);
      current = next ? new URL(next, BASE) : null;
      continue;
    }

    const next = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "application/json,text/html" }, redirect: "manual" });
    jar.addFrom(next.headers);
    const nextBody = await json(next);
    const loc = locationOf(next, nextBody);
    current = loc ? new URL(loc, BASE) : null;
  }
  ok("OAuth sign-in + consent returned an authorization code", Boolean(code), { hops });
  if (!code) return;

  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${BASE}/callback`,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP_RESOURCE,
    }).toString(),
  });
  const tokenBody = await json(tokenRes);
  const token = tokenBody.access_token;
  ok("token exchange issued an access token", tokenRes.status === 200 && Boolean(token), { status: tokenRes.status, scope: tokenBody.scope });
  if (!token) return;

  // MCP calls
  const tools = await rpc(token, "tools/list", {}, 1);
  const names = (tools.body?.result?.tools || []).map((t) => t.name);
  ok("authenticated tools/list", tools.status === 200 && names.length > 0, { count: names.length, hasEventsTool: names.includes("list_recent_events"), raw: names.length ? undefined : tools.raw });

  const discover = await rpc(token, "server/discover", {}, 2);
  const extensions = discover.body?.result?.capabilities?.extensions || {};
  ok("server/discover advertises the Events extension", Boolean(extensions["io.modelcontextprotocol/events"]), {
    extensions: Object.keys(extensions),
  });

  const list = await rpc(token, "events/list", {}, 3);
  const events = list.body?.result?.events || [];
  ok("events/list returns both event types", list.status === 200 && events.length === 2, { names: events.map((e) => e.name) });

  const bootstrap = await rpc(token, "events/poll", { name: "order.created", arguments: {}, cursor: null }, 4);
  const cursor = bootstrap.body?.result?.cursor;
  ok("events/poll bootstrap returns no history", bootstrap.status === 200 && (bootstrap.body?.result?.events || []).length === 0, {
    hasCursor: Boolean(cursor),
    truncated: bootstrap.body?.result?.truncated,
  });

  const badSubscribe = await rpc(token, "events/subscribe", {
    name: "order.created",
    arguments: {},
    delivery: { mode: "webhook", url: "http://example.com/hook", secret: "whsec_" + Buffer.alloc(32, 1).toString("base64") },
    cursor: null,
  }, 5);
  ok("events/subscribe rejects a non-https webhook", badSubscribe.body?.error?.code === -32602, { code: badSubscribe.body?.error?.code });

  const recent = await rpc(token, "tools/call", { name: "list_recent_events", arguments: { limit: 5 } }, 6);
  const recentResult = recent.body?.result;
  ok("list_recent_events fallback works", recent.status === 200 && !recentResult?.isError, {
    isError: Boolean(recentResult?.isError),
    eventCount: recentResult?.structuredContent?.events?.length ?? null,
  });

  // Optional: create one real order, then read the events it produced.
  const trigger = process.env.STEP15_TRIGGER_ORDER;
  if (trigger) {
    const args = JSON.parse(trigger);
    const created = await rpc(token, "tools/call", { name: "create_order", arguments: args }, 7);
    const createdResult = created.body?.result;
    ok("create_order succeeded", created.status === 200 && !createdResult?.isError, {
      isError: Boolean(createdResult?.isError),
      message: createdResult?.isError ? String(createdResult?.content?.[0]?.text ?? "").slice(0, 160) : undefined,
    });

    // A null cursor means "start from now": it returns the head and no history.
    const headAfterFirst = await rpc(token, "events/poll", { name: "order.created", arguments: {}, cursor: null }, 8);
    const headCursor = headAfterFirst.body?.result?.cursor;
    ok("events/poll with a null cursor returns the head and no history",
      headAfterFirst.status === 200 && Boolean(headCursor) && (headAfterFirst.body?.result?.events || []).length === 0,
      { hasCursor: Boolean(headCursor), count: (headAfterFirst.body?.result?.events || []).length });

    const secondArgs = { ...args, order_number: `${args.order_number}-B` };
    const createdSecond = await rpc(token, "tools/call", { name: "create_order", arguments: secondArgs }, 9);
    ok("second create_order succeeded", createdSecond.status === 200 && !createdSecond.body?.result?.isError, {
      isError: Boolean(createdSecond.body?.result?.isError),
    });

    const polled = await rpc(token, "events/poll", { name: "order.created", arguments: {}, cursor: headCursor }, 10);
    const polledEvents = polled.body?.result?.events || [];
    ok("events/poll returns exactly the new order.created event", polledEvents.length === 1 && polledEvents[0]?.name === "order.created", {
      count: polledEvents.length,
      names: polledEvents.map((e) => e.name),
    });

    // The threshold must fire once per company per month: the first order crossed
    // it, so the second order produces no second threshold event.
    const thresholdPoll = await rpc(token, "events/poll", { name: "sales.threshold_reached", arguments: {}, cursor: headCursor }, 11);
    ok("sales.threshold_reached does not repeat for the same month", (thresholdPoll.body?.result?.events || []).length === 0, {
      count: (thresholdPoll.body?.result?.events || []).length,
    });

    const nextCursor = polled.body?.result?.cursor;
    const again = await rpc(token, "events/poll", { name: "order.created", arguments: {}, cursor: nextCursor }, 12);
    ok("a second poll from the returned cursor returns nothing (cursor advances)", (again.body?.result?.events || []).length === 0, {
      count: (again.body?.result?.events || []).length,
    });

    const recent2 = await rpc(token, "tools/call", { name: "list_recent_events", arguments: { limit: 10 } }, 13);
    const recentEvents = recent2.body?.result?.structuredContent?.events || [];
    const ids = new Set(recentEvents.map((e) => e.eventId));
    ok("list_recent_events shows both event types with unique ids",
      recentEvents.some((e) => e.name === "order.created") &&
        recentEvents.some((e) => e.name === "sales.threshold_reached") &&
        recentEvents.filter((e) => e.name === "sales.threshold_reached").length === 1 &&
        ids.size === recentEvents.length,
      { count: recentEvents.length, names: recentEvents.map((e) => e.name) });
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error("live verify failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
