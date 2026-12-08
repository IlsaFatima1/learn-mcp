#!/usr/bin/env node
/**
 * Real staging E2E against the deployed Step 12 Worker.
 * Uses the live Better Auth OAuth flow (DCR + PKCE + session + consent) and real
 * MCP JSON-RPC over HTTP. Reads credentials from env, never prints tokens.
 */
import { createHash, randomBytes } from "node:crypto";

const BASE = (process.env.STAGING_BASE || "").replace(/\/$/, "");
const EMAIL = process.env.STAGING_EMAIL || "";
const PASSWORD = process.env.STAGING_PASSWORD || "";
if (!BASE || !EMAIL || !PASSWORD) {
  console.error("missing STAGING_BASE / STAGING_EMAIL / STAGING_PASSWORD");
  process.exit(2);
}

const b64url = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const sha256 = (s) => createHash("sha256").update(s).digest();

class Jar {
  constructor() { this.m = new Map(); }
  addFrom(res) {
    const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const c of raw) {
      const [kv] = c.split(";");
      const eq = kv.indexOf("=");
      if (eq > 0) this.m.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
  }
  header() { return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
}

async function j(res) {
  const t = await res.text();
  try { return JSON.parse(t); } catch { return { raw: t.slice(0, 400) }; }
}
function locOf(res, body) {
  const l = res.headers.get("location");
  if (l) return l;
  if (body && typeof body.url === "string") return body.url;
  if (body && typeof body.redirectTo === "string") return body.redirectTo;
  return null;
}
function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

const checks = [];
const ok = (name, pass, extra = {}) => { checks.push({ name, pass: !!pass, ...extra }); };

async function mcp(token, method, params, id, extra = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...extra,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (params && typeof params.name === "string") headers["mcp-name"] = params.name;
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "step12-staging-e2e", version: "1" },
  };
  const withMeta = params && typeof params === "object" ? { ...params, _meta: { ...(params._meta || {}), ...meta } } : params;
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: withMeta }) });
  const text = await res.text();
  let body = null;
  if (text.includes("data:")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try { const p = JSON.parse(line.slice(5).trim()); if (p.id === id || p.result || p.error) body = p; } catch {}
    }
  }
  if (!body) { try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 400) }; } }
  return { status: res.status, body };
}

function toolJson(body) {
  const structured = body?.result?.structuredContent;
  if (structured && typeof structured === "object") return structured;
  const txt = body?.result?.content?.find?.((c) => c.type === "text")?.text;
  if (!txt) return body?.result ?? body;
  try { return JSON.parse(txt); } catch { return { text: txt }; }
}

const out = { base: BASE, checks };
try {
  // metadata
  const prRes = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  const pr = await j(prRes);
  ok("protected resource metadata", prRes.status === 200 && !!pr.resource, { resource: pr.resource });

  let asMeta = null;
  for (const p of ["/.well-known/oauth-authorization-server", "/api/auth/.well-known/oauth-authorization-server"]) {
    const r = await fetch(BASE + p);
    const b = await j(r);
    if (r.status === 200 && b.authorization_endpoint) { asMeta = b; break; }
  }
  ok("auth server metadata", !!asMeta?.token_endpoint && !!asMeta?.registration_endpoint, {
    hasRegistration: !!asMeta?.registration_endpoint,
  });
  if (!asMeta) throw new Error("no auth server metadata");

  // dynamic client registration
  const redirectUri = "http://127.0.0.1:8765/callback";
  const regRes = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "step12-staging-e2e",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile mcp:read",
    }),
  });
  const reg = await j(regRes);
  ok("dynamic client registration", regRes.status === 201 || regRes.status === 200, { status: regRes.status, hasClientId: !!reg.client_id });
  if (!reg.client_id) throw new Error("no client_id: " + JSON.stringify(reg).slice(0, 300));

  // authorize with PKCE; the deployed pages handle sign-in and consent
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(sha256(verifier));
  const state = b64url(randomBytes(16));
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", reg.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile mcp:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", `${BASE}/mcp`);

  const jar = new Jar();
  let res = await fetch(authUrl.toString(), { headers: { accept: "application/json,text/html" }, redirect: "manual" });
  jar.addFrom(res);
  let body = await j(res);
  let loc = locOf(res, body);
  if (!loc) throw new Error(`authorize did not redirect (${res.status})`);
  let current = new URL(loc, BASE);
  let code = null;
  for (let hop = 0; hop < 15 && !code; hop++) {
    if (current.pathname === "/callback" && current.searchParams.get("code")) { code = current.searchParams.get("code"); break; }
    if (current.pathname === "/sign-in") {
      const page = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(page);
      const html = await page.text();
      const m = html.match(/name="oauth_query"\s+value="([^"]+)"/);
      const oauthQuery = m ? decodeEntities(m[1]) : current.searchParams.get("oauth_query") || current.search.slice(1);
      const signIn = await fetch(`${BASE}/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE, accept: "text/html,application/json" },
        body: new URLSearchParams({ email: EMAIL, password: PASSWORD, oauth_query: oauthQuery }).toString(),
        redirect: "manual",
      });
      jar.addFrom(signIn);
      const sb = await j(signIn);
      const next = locOf(signIn, sb);
      if (!next) throw new Error(`sign-in did not redirect (${signIn.status})`);
      current = new URL(next, BASE);
      continue;
    }
    if (current.pathname === "/consent") {
      const page = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(page);
      const html = await page.text();
      const m = html.match(/name="oauth_query"\s+value="([^"]+)"/);
      const oauthQuery = m ? decodeEntities(m[1]) : current.searchParams.get("oauth_query") || "";
      const scopes = [...html.matchAll(/name="scope"\s+value="([^"]+)"/g)].map((x) => x[1]);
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
      jar.addFrom(consent);
      const cb = await j(consent);
      const next = locOf(consent, cb);
      if (!next) throw new Error(`consent did not redirect (${consent.status})`);
      current = new URL(next, BASE);
      continue;
    }
    const nres = await fetch(current.toString(), { headers: { cookie: jar.header(), accept: "application/json,text/html" }, redirect: "manual" });
    jar.addFrom(nres);
    const nb = await j(nres);
    const next = locOf(nres, nb);
    if (!next) throw new Error(`flow stuck at ${current.pathname} (${nres.status})`);
    current = new URL(next, BASE);
  }
  if (!code) throw new Error("no authorization code");
  ok("oauth authorize produced code", true, { stateMatches: current.searchParams.get("state") === state });

  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }).toString(),
  });
  const tok = await j(tokenRes);
  ok("token exchange", tokenRes.status === 200 && !!tok.access_token, { status: tokenRes.status, tokenType: tok.token_type, scope: tok.scope });
  const token = tok.access_token;
  if (!token) throw new Error("no access token: " + JSON.stringify(tok).slice(0, 200));

  const list = await mcp(token, "tools/list", {}, 2);
  const names = (list.body?.result?.tools || []).map((t) => t.name);
  ok("tools/list", list.status === 200 && names.length > 0, { status: list.status, count: names.length, hasImportTools: ["bulk_import_orders", "get_import_status", "recover_import"].every((n) => names.includes(n)) });

  const envInfo = await mcp(token, "tools/call", { name: "get_environment_info", arguments: {} }, 3);
  const envJson = toolJson(envInfo.body);
  ok("environment identity is staging", envJson?.workerName === "learn-mcp-step-12-staging", {
    workerName: envJson?.workerName,
    hyperdriveId: envJson?.configuredHyperdriveId,
    tenantsBinding: envJson?.tenantsBinding,
  });

  const stamp = Date.now();
  const csv = [
    "order_number,customer_id,product_id,quantity",
    `stg-${stamp}-1,staging-cust-1,staging-prod-1,2`,
    `stg-${stamp}-2,staging-cust-1,staging-prod-2,1`,
    `stg-${stamp}-3,staging-cust-2,staging-prod-1,5`,
    `stg-${stamp}-4,missing-cust,staging-prod-1,1`,
  ].join("\n");

  const created = await mcp(token, "tools/call", { name: "bulk_import_orders", arguments: { csv } }, 4);
  const c = toolJson(created.body);
  ok("bulk_import_orders accepted", created.status === 200 && typeof c.importId === "string", {
    status: created.status,
    importId: c.importId,
    totalRows: c.totalRows,
    queuedRows: c.queuedRows,
    invalidRows: c.invalidRows,
    batches: c.batches,
  });
  out.importId = c.importId;

  let status = null;
  const tries = Number(process.env.POLL_TRIES || 20);
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const s = await mcp(token, "tools/call", { name: "get_import_status", arguments: { import_id: c.importId } }, 5);
    status = toolJson(s.body);
    if (status?.finished) break;
  }
  ok("import finished via queue consumer", !!status?.finished, {
    status: status?.status,
    total: status?.totalRows,
    processed: status?.processedRows,
    successful: status?.successfulRows,
    failed: status?.failedRows,
    errorSummary: status?.errorSummary,
  });
  out.status = status;

  const rec = await mcp(token, "tools/call", { name: "recover_import", arguments: { import_id: c.importId, stale_ms: 30000 } }, 6);
  const recJson = toolJson(rec.body);
  ok("recover_import responds", rec.status === 200 && !!recJson && typeof recJson.action === "string", { action: recJson?.action, note: recJson?.note });
  out.recover = recJson;

  const missing = await mcp(token, "tools/call", { name: "get_import_status", arguments: { import_id: "imp-does-not-exist" } }, 7);
  ok("unknown import rejected", missing.status === 200 && !!missing.body?.result?.isError, { status: missing.status, isError: !!missing.body?.result?.isError });

  out.pass = checks.every((x) => x.pass);
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.pass ? 0 : 1);
} catch (err) {
  out.pass = false;
  out.error = String(err && err.message ? err.message : err);
  console.log(JSON.stringify(out, null, 2));
  process.exit(1);
}
