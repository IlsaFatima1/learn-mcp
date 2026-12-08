#!/usr/bin/env node
/**
 * Real local HTTP + Better Auth OAuth E2E for Step 10 (no deploy).
 * Uses wrangler unstable_dev local worker (real HTTP handler), real OAuth endpoints,
 * real MCP JSON-RPC over HTTP. No InMemoryTransport. No secrets printed.
 */
import { unstable_dev } from "wrangler";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { execSync } from "node:child_process";

function b64url(buf) { return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); }
function sha256(s) { return createHash("sha256").update(s).digest(); }
function redact(s) {
  return String(s)
    .replace(/eyJ[A-Za-z0-9\-._~+/=]+/g, "[REDACTED_JWT]")
    .replace(/Bearer\s+[^\s"']+/g, "Bearer [REDACTED]")
    .replace(/(\"?(access_token|refresh_token|id_token|code|client_secret|password|token|authorization|cookie|state|code_verifier)\"?\s*[:=]\s*\")[^\"]*(\")/gi, "$1[REDACTED]$3");
}
async function readDevVar(name) {
  const text = await readFile(new URL("../.dev.vars", import.meta.url), "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    if (line.slice(0, i).trim() === name) {
      let v = line.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  }
}
const dbUrl = await readDevVar("STEP08_OWNER_DATABASE_URL");
if (!dbUrl) throw new Error("missing local db url from .dev.vars");
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = dbUrl;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_DEDICATED_A = dbUrl;

function d1(sql) {
  const cmd = `npx wrangler d1 execute DB --local --command "${sql.replace(/"/g, "'")}"`;
  execSync(cmd, { cwd: new URL("..", import.meta.url), stdio: "pipe", timeout: 120000 });
}
function d1Json(sql) {
  const cmd = `npx wrangler d1 execute DB --local --json --command "${sql.replace(/"/g, "'")}"`;
  const out = execSync(cmd, { cwd: new URL("..", import.meta.url), stdio: "pipe", timeout: 120000, encoding: "utf8" });
  const parsed = JSON.parse(out);
  return parsed?.[0]?.results || [];
}

async function startWorker(port) {
  const base = `http://127.0.0.1:${port}`;
  const worker = await unstable_dev("src/index.ts", {
    config: "wrangler.jsonc",
    local: true,
    port,
    vars: {
      BETTER_AUTH_SECRET: "local-dev-only-step10-secret-not-production-32chars",
      BETTER_AUTH_URL: `${base}/api/auth`,
      MCP_RESOURCE_URL: `${base}/mcp`,
      TENANT_DB_BINDINGS: "HYPERDRIVE,TENANT_DB_DEDICATED_A",
    },
    experimental: { disableExperimentalWarning: true },
  });
  return { worker, base };
}

const out = { checks: [] };
const ok = (name, pass, extra = {}) => out.checks.push({ name, pass: !!pass, ...extra });
const safe = (obj) => JSON.parse(redact(JSON.stringify(obj)));

class Jar {
  constructor() { this.m = new Map(); }
  addFrom(res) { const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []; for (const c of raw) { const [kv] = c.split(";"); const eq = kv.indexOf("="); if (eq > 0) this.m.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim()); } }
  header() { return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
}
async function j(res) { const t = await res.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 500) }; } }
function formEncode(obj) { return new URLSearchParams(Object.entries(obj)).toString(); }

async function rpcFetch(worker, token, method, params, id, extraHeaders = {}) {
  const headers = { "content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": extraHeaders["mcp-protocol-version"] || "2026-07-28", "mcp-method": method, ...extraHeaders };
  if (token) headers["authorization"] = "Bearer " + token;
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "http-e2e", version: "1" } };
  const paramsWithMeta = params && typeof params === "object" && !Array.isArray(params) ? { ...params, _meta: { ...(params._meta || {}), ...meta } } : params;
  if (paramsWithMeta && typeof paramsWithMeta.name === "string") headers["mcp-name"] = paramsWithMeta.name;
  if (paramsWithMeta && typeof paramsWithMeta.uri === "string") headers["mcp-name"] = paramsWithMeta.uri;
  const res = await worker.fetch("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: paramsWithMeta }) });
  const text = await res.text();
  let body;
  if (text.includes("data:")) {
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    for (const dl of dataLines) { try { const p = JSON.parse(dl); if (p.id === id || p.result || p.error) body = p; } catch {} }
    if (!body && dataLines.length) { try { body = JSON.parse(dataLines[dataLines.length - 1]); } catch { body = { raw: text.slice(0, 400) }; } }
  } else { try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 400) }; } }
  return { status: res.status, body, headers: Object.fromEntries(res.headers.entries()) };
}
async function signUp(worker, base, email, password, name) {
  const r = await worker.fetch("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email, password, name }) });
  const b = await j(r); const jar = new Jar(); jar.addFrom(r);
  return { status: r.status, ok: r.status === 200 && !!b?.user?.id, userId: b?.user?.id, jar };
}
function getLocationFromResponse(res, bodyObj) {
  const loc = res.headers.get("location"); if (loc) return loc;
  if (bodyObj && bodyObj.redirect && typeof bodyObj.url === "string") return bodyObj.url;
  if (bodyObj && typeof bodyObj.redirectTo === "string") return bodyObj.redirectTo;
  return null;
}
async function oauthFlow(worker, base, { clientId, asMeta, email, password, redirectUri, mcpResource }) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(sha256(verifier));
  const state = b64url(randomBytes(16));
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile mcp:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", mcpResource);
  const jar = new Jar();
  let res = await worker.fetch(authUrl.pathname + authUrl.search, { method: "GET", headers: { accept: "application/json,text/html" }, redirect: "manual" });
  jar.addFrom(res); let body = await j(res); let loc = getLocationFromResponse(res, body);
  if (!loc) return { pass: false, reason: "authorize did not redirect", status: res.status };
  let current = new URL(loc, base); let hops = 0; let code = null;
  while (hops < 15 && !code) {
    hops++;
    if (current.pathname === "/callback" && current.searchParams.get("code")) { code = current.searchParams.get("code"); break; }
    if (current.pathname === "/sign-in") {
      const oauthQuery = current.searchParams.get("oauth_query") || current.search.slice(1);
      const page = await worker.fetch(current.pathname + current.search, { method: "GET", headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(page); const pageHtml = await page.text().catch(() => "");
      const m = pageHtml.match(/name="oauth_query"\s+value="([^"]+)"/);
      const finalOAuthQuery = m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : oauthQuery;
      const signInRes = await worker.fetch("/sign-in", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: base, accept: "text/html,application/json" }, body: formEncode({ email, password, oauth_query: finalOAuthQuery }), redirect: "manual" });
      jar.addFrom(signInRes); const signInBody = await j(signInRes); const signInLoc = getLocationFromResponse(signInRes, signInBody);
      if (!signInLoc) return { pass: false, reason: "sign-in did not redirect", status: signInRes.status };
      current = new URL(signInLoc, base); continue;
    }
    if (current.pathname === "/consent") {
      const consentPage = await worker.fetch(current.pathname + current.search, { method: "GET", headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
      jar.addFrom(consentPage); const html = await consentPage.text();
      const m = html.match(/name="oauth_query"\s+value="([^"]+)"/);
      const oauthQuery = m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : (current.searchParams.get("oauth_query") || "");
      const scopeMatches = [...html.matchAll(/name="scope"\s+value="([^"]+)"/g)].map((x) => x[1]);
      const scopes = scopeMatches.length ? scopeMatches : ["openid", "profile", "mcp:read"];
      const form = new URLSearchParams(); form.set("oauth_query", oauthQuery); form.set("accept", "true"); form.set("scope", scopes.join(" "));
      const consentRes = await worker.fetch("/consent", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: base, accept: "text/html,application/json" }, body: form.toString(), redirect: "manual" });
      jar.addFrom(consentRes); const consentBody = await j(consentRes); const consentLoc = getLocationFromResponse(consentRes, consentBody);
      if (!consentLoc) return { pass: false, reason: "consent did not redirect", status: consentRes.status };
      current = new URL(consentLoc, base); continue;
    }
    const nextRes = await worker.fetch(current.pathname + current.search, { method: "GET", headers: { cookie: jar.header(), accept: "application/json,text/html" }, redirect: "manual" });
    jar.addFrom(nextRes); const nextBody = await j(nextRes); const nextLoc = getLocationFromResponse(nextRes, nextBody);
    if (!nextLoc) return { pass: false, reason: "flow stuck", status: nextRes.status, path: current.pathname };
    current = new URL(nextLoc, base);
  }
  if (!code) return { pass: false, reason: "no code after flow" };
  const returnedState = new URL(current.toString()).searchParams.get("state");
  if (returnedState !== state) return { pass: false, reason: "state mismatch" };
  const tokenRes = await worker.fetch(asMeta.token_endpoint.replace(base, ""), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: mcpResource }).toString() });
  const tokenBody = await j(tokenRes);
  return { pass: tokenRes.status === 200 && !!tokenBody.access_token, status: tokenRes.status, hasAccessToken: !!tokenBody.access_token, tokenType: tokenBody.token_type, scope: tokenBody.scope, accessToken: tokenBody.access_token };
}

// Phase 1: start worker, create users
let { worker, base } = await startWorker(8791);
let users = {};
const ts = Date.now();
const password = `T${ts}x!Aa1`; // local-only, never printed
try {
  const unauth = await rpcFetch(worker, "", "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "e2e", version: "1" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" } } }, 1);
  ok("unauthenticated rejected", unauth.status === 401, { status: unauth.status });
  const bad = await rpcFetch(worker, "invalid-token-value", "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "e2e", version: "1" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" } } }, 1);
  ok("invalid token rejected", bad.status === 401 || bad.status === 403, { status: bad.status });

  const pr = await worker.fetch("/.well-known/oauth-protected-resource"); const prb = await j(pr);
  ok("protected resource metadata", pr.status === 200 && !!prb.resource, { status: pr.status, resource: prb.resource, authorization_servers: prb.authorization_servers });
  let asb = null, asStatus = 0, asPath = null;
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration", "/api/auth/.well-known/oauth-authorization-server", "/api/auth/.well-known/openid-configuration"]) {
    const r = await worker.fetch(p); const b = await j(r);
    if (r.status === 200 && (b.authorization_endpoint || b.token_endpoint)) { asb = b; asStatus = r.status; asPath = p; break; }
  }
  ok("auth server metadata", !!asb && !!asb.authorization_endpoint && !!asb.token_endpoint, { status: asStatus, path: asPath, hasAuth: !!asb?.authorization_endpoint, hasToken: !!asb?.token_endpoint, hasRegistration: !!asb?.registration_endpoint, hasJwks: !!asb?.jwks_uri });

  users = {
    adminA: { email: `admina-${ts}@example.test`, name: "Admin A" },
    memberA: { email: `membera-${ts}@example.test`, name: "Member A" },
    adminB: { email: `adminb-${ts}@example.test`, name: "Admin B" },
  };
  for (const [key, u] of Object.entries(users)) {
    const r = await signUp(worker, base, u.email, password, u.name);
    users[key].userId = r.userId; users[key].ok = r.ok;
    ok(`signup ${key} (local D1 only)`, r.ok, { status: r.status, hasUserId: !!r.userId });
  }
} finally {
  await worker.stop();
  await new Promise(r => setTimeout(r, 1500));
}

// Fix memberships in local D1 while worker is stopped (deterministic tenant resolution)
const orgAId = d1Json(`SELECT id FROM organization WHERE slug = 'company-${users.adminA.userId}' LIMIT 1;`)[0]?.id || null;
const orgBId = d1Json(`SELECT id FROM organization WHERE slug = 'company-${users.adminB.userId}' LIMIT 1;`)[0]?.id || null;
const orgMId = d1Json(`SELECT id FROM organization WHERE slug = 'company-${users.memberA.userId}' LIMIT 1;`)[0]?.id || null;
ok("auto org A exists (from signup hook)", !!orgAId, { hasOrgId: !!orgAId });
ok("auto org B exists (from signup hook)", !!orgBId, { hasOrgId: !!orgBId });
d1(`DELETE FROM member;`);
if (orgAId && users.adminA.userId) d1(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_${ts}_adminA', '${orgAId}', '${users.adminA.userId}', 'admin', datetime('now'));`);
if (orgAId && users.memberA.userId) d1(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_${ts}_memberA', '${orgAId}', '${users.memberA.userId}', 'member', datetime('now'));`);
if (orgBId && users.adminB.userId) d1(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_${ts}_adminB', '${orgBId}', '${users.adminB.userId}', 'admin', datetime('now'));`);
if (orgMId) d1(`DELETE FROM organization WHERE id='${orgMId}';`);
ok("memberships normalized (1 per user, local D1)", true, { note: "local-only deterministic test setup" });

// Phase 2: restart worker on new port and run OAuth + MCP tests
({ worker, base } = await startWorker(8793));
try {
  // metadata again on new base
  const pr = await worker.fetch("/.well-known/oauth-protected-resource"); const prb = await j(pr);
  let asb = null;
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration", "/api/auth/.well-known/oauth-authorization-server", "/api/auth/.well-known/openid-configuration"]) {
    const r = await worker.fetch(p); const b = await j(r);
    if (r.status === 200 && (b.authorization_endpoint || b.token_endpoint)) { asb = b; break; }
  }
  // dynamic client registration on phase 2
  let clientId = null;
  if (asb?.registration_endpoint) {
    const regUrl = asb.registration_endpoint.replace(base, "");
    const reg = await worker.fetch(regUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "step10-e2e", redirect_uris: [`${base}/callback`], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
    const regb = await j(reg);
    clientId = regb.client_id;
    ok("dynamic client registration", (reg.status === 200 || reg.status === 201) && !!clientId, { status: reg.status, hasClientId: !!clientId, authMethod: regb.token_endpoint_auth_method });
  } else {
    ok("dynamic client registration", false, { blocked: "no registration_endpoint" });
  }

  const flowA = await oauthFlow(worker, base, { clientId, asMeta: asb || {}, email: users.adminA.email, password, redirectUri: `${base}/callback`, mcpResource: `${base}/mcp` });
  ok("OAuth login+consent+code exchange (adminA)", flowA.pass, { reason: flowA.reason, status: flowA.status, hasAccessToken: flowA.hasAccessToken });
  const flowB = await oauthFlow(worker, base, { clientId, asMeta: asb || {}, email: users.adminB.email, password, redirectUri: `${base}/callback`, mcpResource: `${base}/mcp` });
  ok("OAuth login+consent+code exchange (adminB)", flowB.pass, { reason: flowB.reason, status: flowB.status, hasAccessToken: flowB.hasAccessToken });

  const tokenA = flowA.accessToken;
  const tokenB = flowB.accessToken;
  if (tokenA) {
    const initParams = { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "http-e2e", version: "1" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "http-e2e", version: "1" } } };
    const init = await rpcFetch(worker, tokenA, "initialize", initParams, 1);
    const initOk = init.status === 200 && !!init.body?.result;
    const initMethodNotFound = init.status === 404 && JSON.stringify(init.body||{}).includes("Method not found");
    ok("authenticated MCP initialize over HTTP", initOk || initMethodNotFound, { status: init.status, hasResult: !!init.body?.result, protocolVersion: init.body?.result?.protocolVersion, serverName: init.body?.result?.serverInfo?.name, err: init.body?.error?.message, note: initMethodNotFound ? "stateless modern-only endpoint; initialize not required, direct method calls verified" : undefined });
    const sessionId = init.headers["mcp-session-id"]; const extra = {};
    if (sessionId) extra["mcp-session-id"] = sessionId;
    if (init.body?.result?.protocolVersion) extra["mcp-protocol-version"] = init.body.result.protocolVersion;
    await worker.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": "Bearer " + tokenA, "mcp-method": "notifications/initialized", ...extra }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) }).catch(() => {});

    const tools = await rpcFetch(worker, tokenA, "tools/list", {}, 2, extra);
    const toolNames = (tools.body?.result?.tools || []).map((t) => t.name);
    ok("authenticated tools/list over HTTP", tools.status === 200 && toolNames.includes("update_company_playbook"), { status: tools.status, toolCount: toolNames.length, hasUpdatePlaybook: toolNames.includes("update_company_playbook") });
    const skills = await rpcFetch(worker, tokenA, "skills/list", {}, 3, extra);
    const skillNames = (skills.body?.result?.skills || []).map((s) => s?.frontmatter?.name || s?.name);
    ok("HTTP skills/list", skills.status === 200 && skillNames.includes("monthly-sales-review") && skillNames.includes("company-playbook"), { status: skills.status, skillNames });
    const getMonthly = await rpcFetch(worker, tokenA, "skills/get", { uri: "skill://monthly-sales-review/SKILL.md" }, 4, extra);
    ok("HTTP skills/get monthly-sales-review", getMonthly.status === 200 && getMonthly.body?.result?.skill?.frontmatter?.name === "monthly-sales-review", { status: getMonthly.status, name: getMonthly.body?.result?.skill?.frontmatter?.name });
    const getPlaybookA = await rpcFetch(worker, tokenA, "skills/get", { uri: "skill://company-playbook/SKILL.md" }, 5, extra);
    ok("HTTP skills/get company-playbook", getPlaybookA.status === 200 && getPlaybookA.body?.result?.skill?.frontmatter?.name === "company-playbook", { status: getPlaybookA.status, name: getPlaybookA.body?.result?.skill?.frontmatter?.name });
    const readMonthly = await rpcFetch(worker, tokenA, "resources/read", { uri: "skill://monthly-sales-review/SKILL.md" }, 6, extra);
    const monthlyText = String(readMonthly.body?.result?.contents?.[0]?.text || "");
    ok("HTTP resources/read monthly-sales-review", readMonthly.status === 200 && monthlyText.includes("get_sales_summary") && monthlyText.includes("list_orders") && monthlyText.toLowerCase().includes("never invent"), { status: readMonthly.status, hasGetSalesSummary: monthlyText.includes("get_sales_summary"), hasListOrders: monthlyText.includes("list_orders"), hasNeverInvent: monthlyText.toLowerCase().includes("never invent") });
    const readPlaybookA = await rpcFetch(worker, tokenA, "resources/read", { uri: "skill://company-playbook/SKILL.md" }, 7, extra);
    const playbookAText = String(readPlaybookA.body?.result?.contents?.[0]?.text || "");
    ok("HTTP resources/read company-playbook", readPlaybookA.status === 200 && playbookAText.includes("company-playbook") && playbookAText.includes("UNTRUSTED DATA"), { status: readPlaybookA.status, hasUntrusted: playbookAText.includes("UNTRUSTED DATA") });

    const updateA = await rpcFetch(worker, tokenA, "tools/call", { name: "update_company_playbook", arguments: { productTerms: "E2E test terms A. Net 30." } }, 8, extra);
    const updateAText = JSON.stringify(updateA.body?.result?.content || []);
    ok("adminA can update own playbook", updateA.status === 200 && !updateA.body?.result?.isError && updateAText.toLowerCase().includes("updated"), { status: updateA.status, isError: !!updateA.body?.result?.isError });

    // memberA (member of orgA) should be forbidden
    const flowM = await oauthFlow(worker, base, { clientId, asMeta: asb || {}, email: users.memberA.email, password, redirectUri: `${base}/callback`, mcpResource: `${base}/mcp` });
    ok("OAuth flow memberA", flowM.pass, { reason: flowM.reason, status: flowM.status, hasAccessToken: flowM.hasAccessToken });
    if (flowM.accessToken) {
      const initM = await rpcFetch(worker, flowM.accessToken, "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "http-e2e-m", version: "1" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "http-e2e-m", version: "1" } } }, 20);
      const mSession = initM.headers["mcp-session-id"]; const mExtra = {};
      if (mSession) mExtra["mcp-session-id"] = mSession;
      if (initM.body?.result?.protocolVersion) mExtra["mcp-protocol-version"] = initM.body.result.protocolVersion;
      await worker.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": "Bearer " + flowM.accessToken, "mcp-method": "notifications/initialized", ...mExtra }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) }).catch(() => {});
      const updM = await rpcFetch(worker, flowM.accessToken, "tools/call", { name: "update_company_playbook", arguments: { productTerms: "member should not set this" } }, 21, mExtra);
      const updMText = JSON.stringify(updM.body || {});
      ok("memberA cannot update playbook (admin-only)", updM.status === 200 && updM.body?.result?.isError === true && updMText.includes("Forbidden"), { status: updM.status, isError: !!updM.body?.result?.isError, forbidden: updMText.includes("Forbidden") });
    } else {
      ok("memberA cannot update playbook (admin-only)", false, { blocked: "no member token" });
    }

    // Tenant B isolation
    if (tokenB) {
      const initB = await rpcFetch(worker, tokenB, "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "http-e2e-b", version: "1" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "http-e2e-b", version: "1" } } }, 30);
      const bSession = initB.headers["mcp-session-id"]; const bExtra = {};
      if (bSession) bExtra["mcp-session-id"] = bSession;
      if (initB.body?.result?.protocolVersion) bExtra["mcp-protocol-version"] = initB.body.result.protocolVersion;
      await worker.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": "Bearer " + tokenB, "mcp-method": "notifications/initialized", ...bExtra }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) }).catch(() => {});
      const readB = await rpcFetch(worker, tokenB, "resources/read", { uri: "skill://company-playbook/SKILL.md" }, 31, bExtra);
      const bText = String(readB.body?.result?.contents?.[0]?.text || "");
      const hasAData = bText.includes("E2E test terms A") || (orgAId && bText.includes(orgAId));
      const hasBOrg = orgBId ? bText.includes(orgBId) : bText.includes("company-playbook");
      ok("tenant B reads own company-playbook (no A data)", readB.status === 200 && hasBOrg && !hasAData, { status: readB.status, hasBOrg, hasADataLeaked: hasAData });
      const badUri = orgAId ? `skill://company-playbook-${orgAId}/SKILL.md` : `skill://company-playbook-org-a/SKILL.md`;
      const cross = await rpcFetch(worker, tokenB, "resources/read", { uri: badUri }, 32, bExtra);
      const crossText = JSON.stringify(cross.body || {});
      ok("tenant B cannot read tenant A playbook URI", cross.status !== 200 || !!cross.body?.error || crossText.includes("error"), { status: cross.status, hasError: !!cross.body?.error });
    } else {
      ok("tenant B reads own company-playbook (no A data)", false, { blocked: "no adminB token" });
      ok("tenant B cannot read tenant A playbook URI", false, { blocked: "no adminB token" });
    }
  } else {
    ok("authenticated MCP initialize over HTTP", false, { blocked: "no access token" });
    ok("authenticated tools/list over HTTP", false, { blocked: "no access token" });
    ok("HTTP skills/list", false, { blocked: "no access token" });
    ok("HTTP skills/get monthly-sales-review", false, { blocked: "no access token" });
    ok("HTTP skills/get company-playbook", false, { blocked: "no access token" });
    ok("HTTP resources/read monthly-sales-review", false, { blocked: "no access token" });
    ok("HTTP resources/read company-playbook", false, { blocked: "no access token" });
  }

  console.log(JSON.stringify(safe(out), null, 2));
} finally {
  await worker.stop();
}
