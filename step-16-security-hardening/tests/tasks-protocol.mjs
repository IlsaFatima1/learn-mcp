#!/usr/bin/env node
/**
 * Step 14: real MCP Tasks protocol test over the deployed Streamable HTTP endpoint.
 *
 * There is no Tasks-capable MCP client available (the official client support
 * matrix lists none), so this harness is the client: it completes the real
 * Better Auth OAuth 2.1 + PKCE flow against the deployed Worker, then sends raw
 * JSON-RPC `tools/call`, `tasks/get`, `tasks/update` and `tasks/cancel` requests
 * with the 2026-07-28 protocol headers.
 *
 * Usage (from step-14-tasks):
 *   node tests/tasks-protocol.mjs
 *   STEP14_BASE_URL=http://127.0.0.1:8787 node tests/tasks-protocol.mjs
 *
 * Throwaway probe identities are created on first run and their credentials are
 * kept outside the repo (OS temp dir). Secrets are never printed. The harness
 * only cancels/refuses the reports it creates.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.STEP14_BASE_URL ?? "https://learn-mcp-step-14.stockroom-mcp.workers.dev").replace(/\/$/, "");
const PROTOCOL = "2026-07-28";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const REDIRECT_URI = "http://127.0.0.1:8787/callback";
const CRED_FILE = join(tmpdir(), `step14-tasks-probe-${createHash("sha256").update(BASE).digest("hex").slice(0, 12)}.json`);

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const sha256 = (value) => createHash("sha256").update(value).digest();

// ---------------------------------------------------------------------------
// Result bookkeeping
// ---------------------------------------------------------------------------
const checks = [];
function check(name, pass, details = {}) {
  checks.push({ name, pass: Boolean(pass), ...details });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${Object.keys(details).length ? `  ${JSON.stringify(details)}` : ""}`);
}

// ---------------------------------------------------------------------------
// OAuth 2.1 + PKCE against the deployed Better Auth server
// ---------------------------------------------------------------------------
class CookieJar {
  constructor() { this.cookies = new Map(); }
  addFrom(response) {
    const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const cookie of raw) {
      const [pair] = cookie.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
}

async function readJson(response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; }
}

async function loadCredentials() {
  try { return JSON.parse(await readFile(CRED_FILE, "utf8")); } catch { return { users: {} }; }
}

async function saveCredentials(credentials) {
  await writeFile(CRED_FILE, JSON.stringify(credentials), { mode: 0o600 });
}

/** Create the throwaway identity on first run; it never touches another tenant's data. */
async function ensureUser(credentials, label) {
  if (credentials.users[label]) return credentials.users[label];
  const email = `step14-${label}-${Date.now()}@example.com`;
  const password = `P${randomBytes(12).toString("base64url")}!aA1`;
  const response = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password, name: `Step 14 ${label} probe` }),
  });
  const body = await readJson(response);
  if (!body?.user?.id) throw new Error(`sign-up ${label} failed: HTTP ${response.status} ${body?.message ?? body?.error ?? ""}`);
  credentials.users[label] = { email, password, userId: body.user.id };
  await saveCredentials(credentials);
  return credentials.users[label];
}

async function discoverAuthServer() {
  const resourceMeta = await readJson(await fetch(`${BASE}/.well-known/oauth-protected-resource`));
  let asMeta = await readJson(await fetch(`${BASE}/.well-known/oauth-authorization-server`));
  if (!asMeta.authorization_endpoint) asMeta = await readJson(await fetch(`${BASE}/api/auth/.well-known/oauth-authorization-server`));
  if (!asMeta.authorization_endpoint) asMeta = await readJson(await fetch(`${BASE}/.well-known/openid-configuration`));
  if (!resourceMeta.resource || !asMeta.authorization_endpoint || !asMeta.token_endpoint) {
    throw new Error("OAuth discovery failed: resource or authorization server metadata missing.");
  }
  return { resource: resourceMeta.resource, asMeta };
}

async function registerClient(asMeta, credentials) {
  if (credentials.client?.clientId) return credentials.client;
  if (!asMeta.registration_endpoint) throw new Error("Authorization server has no registration endpoint.");
  const response = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "step14-tasks-protocol-harness",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const body = await readJson(response);
  if (!body.client_id) throw new Error(`dynamic client registration failed: HTTP ${response.status}`);
  credentials.client = { clientId: body.client_id, redirectUri: REDIRECT_URI };
  await saveCredentials(credentials);
  return credentials.client;
}

/** Complete authorize -> sign-in -> consent -> code -> token, returning only the access token. */
async function getAccessToken(credentials, label, { resource, asMeta, client }) {
  const user = await ensureUser(credentials, label);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(sha256(verifier));
  const state = b64url(randomBytes(16));
  const authorizeUrl = new URL(asMeta.authorization_endpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", client.clientId);
  authorizeUrl.searchParams.set("redirect_uri", client.redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile mcp:read");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", resource);

  const jar = new CookieJar();
  let current = authorizeUrl;
  let code = null;
  let signedIn = false;
  let consented = false;
  for (let hop = 0; hop < 25 && !code; hop += 1) {
    const response = await fetch(current, { headers: { cookie: jar.header(), accept: "text/html,application/json" }, redirect: "manual" });
    jar.addFrom(response);
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* HTML page */ }
    let location = response.headers.get("location") ?? body?.url ?? null;
    if (location) {
      const next = new URL(location, BASE);
      if (next.pathname === "/callback" && next.searchParams.get("code")) { code = next.searchParams.get("code"); break; }
      current = next;
      continue;
    }
    const oauthQueryMatch = text.match(/name="oauth_query"\s+value="([^"]+)"/);
    const oauthQuery = oauthQueryMatch
      ? oauthQueryMatch[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      : current.searchParams.get("oauth_query") ?? current.search.slice(1);
    if (current.pathname === "/sign-in" && !signedIn) {
      signedIn = true;
      const post = await fetch(`${BASE}/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE, accept: "text/html,application/json" },
        body: new URLSearchParams({ email: user.email, password: user.password, oauth_query: oauthQuery }).toString(),
        redirect: "manual",
      });
      jar.addFrom(post);
      const postBody = await readJson(post);
      location = post.headers.get("location") ?? postBody?.url ?? null;
      if (!location) throw new Error(`sign-in did not redirect (HTTP ${post.status})`);
      current = new URL(location, BASE);
      continue;
    }
    if (current.pathname === "/consent" && !consented) {
      consented = true;
      const scopes = [...text.matchAll(/name="scope"\s+value="([^"]+)"/g)].map((m) => m[1]);
      const post = await fetch(`${BASE}/consent`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE, accept: "text/html,application/json" },
        body: new URLSearchParams({ oauth_query: oauthQuery, accept: "true", scope: scopes.join(" ") || "openid profile mcp:read" }).toString(),
        redirect: "manual",
      });
      jar.addFrom(post);
      const postBody = await readJson(post);
      location = post.headers.get("location") ?? postBody?.url ?? null;
      if (!location) throw new Error(`consent did not redirect (HTTP ${post.status})`);
      const next = new URL(location, BASE);
      if (next.pathname === "/callback" && next.searchParams.get("code")) { code = next.searchParams.get("code"); break; }
      current = next;
      continue;
    }
    throw new Error(`OAuth flow stuck at ${current.pathname} (HTTP ${response.status})`);
  }
  if (!code) throw new Error("OAuth flow produced no authorization code.");

  const tokenResponse = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: client.redirectUri,
      client_id: client.clientId,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  const token = await readJson(tokenResponse);
  if (!token.access_token) throw new Error(`token exchange failed: HTTP ${tokenResponse.status} ${token.error ?? ""}`);
  return token.access_token;
}

// ---------------------------------------------------------------------------
// Raw JSON-RPC over Streamable HTTP
// ---------------------------------------------------------------------------
let nextId = 1;

function clientMeta(extensions = {}) {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL,
    "io.modelcontextprotocol/clientInfo": { name: "step14-tasks-protocol-harness", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { extensions },
  };
}

async function rpc(token, method, params = {}, { extensions = {}, name } = {}) {
  const id = nextId++;
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": PROTOCOL,
    "mcp-method": method,
  };
  // The Tasks spec requires Mcp-Name to carry the task id on tasks/* requests.
  if (name) headers["mcp-name"] = name;
  const body = {
    jsonrpc: "2.0",
    id,
    method,
    params: { ...params, _meta: { ...(params._meta ?? {}), ...clientMeta(extensions) } },
  };
  const response = await fetch(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  let parsed;
  if (text.includes("data:")) {
    const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    parsed = data.length ? JSON.parse(data[data.length - 1]) : { raw: text.slice(0, 300) };
  } else {
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 300) }; }
  }
  return { httpStatus: response.status, body: parsed };
}

const tasksCall = (token, method, params, withCapability = true) =>
  rpc(token, method, params, { extensions: withCapability ? { [TASKS_EXTENSION]: {} } : {}, name: params.taskId });

async function callTool(token, name, args, { taskCapable = false } = {}) {
  return rpc(token, "tools/call", { name, arguments: args }, {
    extensions: taskCapable ? { [TASKS_EXTENSION]: {} } : {},
    name,
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll tasks/get until predicate or timeout. */
async function pollTask(token, taskId, predicate, { timeoutMs = 90_000, intervalMs = 3_000 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await tasksCall(token, "tasks/get", { taskId });
    const result = last.body?.result;
    if (result && predicate(result)) return result;
    await sleep(intervalMs);
  }
  return last?.body?.result ?? null;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const credentials = await loadCredentials();
const { resource, asMeta } = await discoverAuthServer();
const client = await registerClient(asMeta, credentials);
const tokenA = await getAccessToken(credentials, "a", { resource, asMeta, client });
const tokenB = await getAccessToken(credentials, "b", { resource, asMeta, client });
console.log(`Authenticated probe identities A and B against ${BASE} (tokens never printed).\n`);

// `--cleanup <taskId...>`: cancel leftover probe tasks and exit (no tests run).
if (process.argv.includes("--cleanup")) {
  const ids = process.argv.slice(process.argv.indexOf("--cleanup") + 1);
  for (const taskId of ids) {
    const before = await tasksCall(tokenA, "tasks/get", { taskId });
    const status = before.body?.result?.status ?? before.body?.error?.message ?? "unknown";
    if (before.body?.result && !["completed", "cancelled", "failed"].includes(before.body.result.status)) {
      const cancel = await tasksCall(tokenA, "tasks/cancel", { taskId });
      console.log(`${taskId}: ${status} -> ${cancel.body?.result ? "cancelled (ack)" : JSON.stringify(cancel.body?.error)}`);
    } else {
      console.log(`${taskId}: ${status} (no cancel needed)`);
    }
  }
  process.exit(0);
}

const reportBase = 2000 + (Math.floor(Date.now() / 60000) % 80);

// 1. Capability advertisement
const discover = await rpc(tokenA, "server/discover");
const extensions = discover.body?.result?.capabilities?.extensions ?? {};
check("server/discover advertises the Tasks extension", extensions[TASKS_EXTENSION] !== undefined, { extensions: Object.keys(extensions), resultType: discover.body?.result?.resultType });

const toolList = await rpc(tokenA, "tools/list");
const startTool = (toolList.body?.result?.tools ?? []).find((tool) => tool.name === "start_sales_report");
check("start_sales_report is marked task-capable (optional)", startTool?.execution?.taskSupport === "optional", { taskSupport: startTool?.execution?.taskSupport ?? null });

// 2. Protocol-level negatives before anything is created
const unknownId = `rep-does-not-exist-${Date.now()}`;
const unknownGet = await tasksCall(tokenA, "tasks/get", { taskId: unknownId });
check("tasks/get unknown id -> -32602 Task not found.", unknownGet.body?.error?.code === -32602 && /Task not found/.test(unknownGet.body?.error?.message ?? ""), { code: unknownGet.body?.error?.code ?? null, message: unknownGet.body?.error?.message ?? null });

const noCapability = await tasksCall(tokenA, "tasks/get", { taskId: unknownId }, false);
check(
  "tasks/get without the Tasks capability -> -32021 (spec MUST)",
  noCapability.body?.error?.code === -32021,
  { code: noCapability.body?.error?.code ?? null, gotResult: Boolean(noCapability.body?.result) },
);

// 3. Single-year task creation
const singleYear = reportBase;
const created = await callTool(tokenA, "start_sales_report", { year: singleYear }, { taskCapable: true });
const createResult = created.body?.result;
const taskId = createResult?.taskId;
check("single-year start_sales_report returns CreateTaskResult", createResult?.resultType === "task", { resultType: createResult?.resultType ?? null });
check("CreateTaskResult is flat (no nested `task` wrapper)", createResult !== undefined && !Object.prototype.hasOwnProperty.call(createResult, "task"), { keys: createResult ? Object.keys(createResult) : [] });
check("CreateTaskResult carries the Task seed fields", typeof taskId === "string" && taskId.startsWith("rep-") && typeof createResult?.status === "string" && typeof createResult?.createdAt === "string" && typeof createResult?.ttlMs === "number", { taskId: taskId ?? null, status: createResult?.status ?? null });

const firstGet = await tasksCall(tokenA, "tasks/get", { taskId });
const firstTask = firstGet.body?.result;
check("tasks/get returns resultType complete + DetailedTask", firstTask?.resultType === "complete" && firstTask?.taskId === taskId && ["working", "input_required", "completed", "failed", "cancelled"].includes(firstTask?.status), { resultType: firstTask?.resultType ?? null, status: firstTask?.status ?? null });

const reportStatus = await callTool(tokenA, "get_report_status", { report_id: taskId });
const reportRecord = reportStatus.body?.result?.structuredContent;
check("task id == report id (get_report_status resolves the same id)", reportRecord?.reportId === taskId, { taskId: taskId ?? null, reportId: reportRecord?.reportId ?? null });

// 4. Cross-tenant lookup and cancel are indistinguishable from not found
const crossGet = await tasksCall(tokenB, "tasks/get", { taskId });
const crossUnknown = await tasksCall(tokenB, "tasks/get", { taskId: unknownId });
check(
  "cross-tenant tasks/get is the same not-found error as an unknown id",
  crossGet.body?.error?.code === -32602 && crossUnknown.body?.error?.code === -32602 &&
    crossGet.body?.error?.message === crossUnknown.body?.error?.message,
  { crossCode: crossGet.body?.error?.code ?? null, crossMessage: crossGet.body?.error?.message ?? null, unknownMessage: crossUnknown.body?.error?.message ?? null },
);
const crossCancel = await tasksCall(tokenB, "tasks/cancel", { taskId });
const crossCancelUnknown = await tasksCall(tokenB, "tasks/cancel", { taskId: unknownId });
check(
  "cross-tenant tasks/cancel is the same not-found error as an unknown id",
  crossCancel.body?.error?.code === -32602 && crossCancelUnknown.body?.error?.code === -32602 &&
    crossCancel.body?.error?.message === crossCancelUnknown.body?.error?.message,
  { crossCode: crossCancel.body?.error?.code ?? null, crossMessage: crossCancel.body?.error?.message ?? null },
);

// 5. Cancellation terminates the Workflow and refuses the report
const cancel = await tasksCall(tokenA, "tasks/cancel", { taskId });
check("tasks/cancel acknowledges with resultType complete", cancel.body?.result?.resultType === "complete", { result: cancel.body?.result ?? null });
const cancelled = await pollTask(tokenA, taskId, (task) => task.status === "cancelled", { timeoutMs: 60_000 });
check("cancelled task reports status cancelled", cancelled?.status === "cancelled", { status: cancelled?.status ?? null, statusMessage: cancelled?.statusMessage ?? null });
const cancelledReport = await callTool(tokenA, "get_report_status", { report_id: taskId });
check("cancelled report is refused (can never publish later)", cancelledReport.body?.result?.structuredContent?.status === "refused", { status: cancelledReport.body?.result?.structuredContent?.status ?? null });
const cancelAgain = await tasksCall(tokenA, "tasks/cancel", { taskId });
check("a second tasks/cancel is an idempotent ack", cancelAgain.body?.result?.resultType === "complete", { result: cancelAgain.body?.result ?? null });

// 6. Multi-year input_required, partial updates, accept and decline
async function startMultiYear(year, endYear) {
  const response = await callTool(tokenA, "start_sales_report", { year, end_year: endYear }, { taskCapable: true });
  return response.body?.result;
}

const m1 = await startMultiYear(reportBase + 1, reportBase + 2);
check("multi-year start_sales_report returns CreateTaskResult", m1?.resultType === "task" && typeof m1?.taskId === "string", { resultType: m1?.resultType ?? null });
const m1Input = await pollTask(tokenA, m1.taskId, (task) => task.status === "input_required");
check(
  "multi-year task reaches input_required with an elicitation inputRequest",
  m1Input?.status === "input_required" && m1Input?.inputRequests?.confirm?.method === "elicitation/create",
  { status: m1Input?.status ?? null, keys: m1Input?.inputRequests ? Object.keys(m1Input.inputRequests) : [] },
);

// A response for a key that is not outstanding must be ignored, not treated as a decline.
const bogusUpdate = await tasksCall(tokenA, "tasks/update", { taskId: m1.taskId, inputResponses: { "not-a-real-key": { action: "accept" } } });
check("tasks/update with a non-outstanding key acknowledges", bogusUpdate.body?.result?.resultType === "complete", { result: bogusUpdate.body?.result ?? null });
const afterBogus = await tasksCall(tokenA, "tasks/get", { taskId: m1.taskId });
check("a non-outstanding update leaves the task input_required (no implicit decline)", afterBogus.body?.result?.status === "input_required", { status: afterBogus.body?.result?.status ?? null });
await tasksCall(tokenA, "tasks/cancel", { taskId: m1.taskId }); // cleanup

const m2 = await startMultiYear(reportBase + 3, reportBase + 4);
const m2Input = await pollTask(tokenA, m2.taskId, (task) => task.status === "input_required");
const accept = await tasksCall(tokenA, "tasks/update", { taskId: m2.taskId, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
check("tasks/update accept acknowledges with resultType complete", accept.body?.result?.resultType === "complete", { result: accept.body?.result ?? null });
const resumed = await pollTask(tokenA, m2.taskId, (task) => task.status === "working" || (task.status === "input_required" && Boolean(task.inputRequests?.approval)));
check("accept resumes the task (confirmation consumed)", m2Input?.status === "input_required" && (resumed?.status === "working" || resumed?.status === "input_required"), { before: m2Input?.status ?? null, after: resumed?.status ?? null, nextInput: resumed?.inputRequests ? Object.keys(resumed.inputRequests) : [] });
await tasksCall(tokenA, "tasks/cancel", { taskId: m2.taskId }); // cleanup

const m3 = await startMultiYear(reportBase + 5, reportBase + 6);
await pollTask(tokenA, m3.taskId, (task) => task.status === "input_required");
const decline = await tasksCall(tokenA, "tasks/update", { taskId: m3.taskId, inputResponses: { confirm: { action: "decline" } } });
check("tasks/update decline acknowledges with resultType complete", decline.body?.result?.resultType === "complete", { result: decline.body?.result ?? null });
const declined = await pollTask(tokenA, m3.taskId, (task) => task.status === "cancelled", { timeoutMs: 90_000 });
check("decline refuses the report and cancels the task", declined?.status === "cancelled", { status: declined?.status ?? null, statusMessage: declined?.statusMessage ?? null });
await tasksCall(tokenA, "tasks/cancel", { taskId: m3.taskId }); // idempotent cleanup if the decline check failed

// 7. Summary
const failed = checks.filter((entry) => !entry.pass);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
process.exit(failed.length ? 1 : 0);
