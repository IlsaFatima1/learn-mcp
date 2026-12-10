import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";

// Minimal framework-free OAuth UI helpers for the Step 04 Worker.
// No Google, no SSO, no fake phone/SMS provider. Email/password only.
export type AuthApi = {
  signInEmail?: (input: unknown) => Promise<unknown>;
  signUpEmail?: (input: unknown) => Promise<unknown>;
  oauth2Continue?: (input: unknown) => Promise<unknown>;
  oauth2Consent?: (input: unknown) => Promise<unknown>;
};

export type AuthInstance = {
  api: AuthApi;
  handler: (request: Request) => Promise<Response>;
  $context?: Promise<{
    baseURL?: string;
    secret?: string;
  }>;
};

export type OAuthQueryResult =
  | { ok: true; oauthQuery: string; params: URLSearchParams }
  | { ok: false; reason: string };

const SIGNED_QUERY_PARAMETER_NAME_PARAM = "ba_param";
const SIGNED_QUERY_ISSUED_AT_PARAM = "ba_iat";
const POST_LOGIN_CLEARED_PARAM = "ba_pl";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
export function htmlPage(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f8fafc; color: #0f172a; padding: 1.5rem; }
    @media (prefers-color-scheme: dark) { body { background: #0f172a; color: #e2e8f0; } .card { background: #1e293b; border-color: #334155; } input { background: #0f172a; color: #e2e8f0; border-color: #334155; } }
    .card { width: 100%; max-width: 28rem; background: #ffffff; border: 1px solid #e2e8f0; border-radius: .5rem; padding: 1.5rem; box-shadow: 0 1px 3px rgb(0 0 0 / .08); }
    h1 { font-size: 1.5rem; line-height: 2rem; margin: 0 0 .5rem; }
    p { margin: .5rem 0 1rem; color: #475569; }
    @media (prefers-color-scheme: dark) { p { color: #94a3b8; } }
    label { display: block; font-size: .875rem; font-weight: 500; margin: .75rem 0 .25rem; }
    input { width: 100%; box-sizing: border-box; padding: .5rem .75rem; border: 1px solid #cbd5e1; border-radius: .375rem; font-size: 1rem; }
    button { margin-top: 1rem; width: 100%; padding: .625rem .75rem; border: 0; border-radius: .375rem; background: #0f172a; color: #fff; font-size: 1rem; font-weight: 500; cursor: pointer; }
    @media (prefers-color-scheme: dark) { button { background: #e2e8f0; color: #0f172a; } }
    .tabs { display: flex; gap: .5rem; margin-bottom: 1rem; }
    .tabs button { margin: 0; width: auto; background: transparent; color: inherit; border: 1px solid #cbd5e1; }
    .tabs button[aria-pressed="true"] { background: #0f172a; color: #fff; border-color: #0f172a; }
    @media (prefers-color-scheme: dark) { .tabs button[aria-pressed="true"] { background: #e2e8f0; color: #0f172a; } }
    .hint { font-size: .875rem; }
    .error { color: #b91c1c; font-size: .875rem; margin-top: .5rem; }
    .scope { font-size: .875rem; }
    .client { border: 1px solid #e2e8f0; border-radius: .375rem; padding: .75rem; margin: 1rem 0; }
    .actions { display: flex; gap: .75rem; }
    .actions button { margin: 0; width: auto; }
    .actions button[name="accept"][value="false"] { background: transparent; color: inherit; border: 1px solid #cbd5e1; }
  </style>
  <meta http-equiv="Content-Security-Policy" content="media-src 'self' data: blob: https://assets.claude.ai">
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    ${body}
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
export function errorPage(title: string, message: string, status = 400): Response {
  return new Response(
    htmlPage(title, `<p class="error">${escapeHtml(message)}</p>`).body,
    {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    }
  );
}
export function hiddenOAuthQuery(oauthQuery: string): string {
  return `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}" />`;
}

/**
 * Reimplements @better-auth/oauth-provider's buildSignedOAuthQuery for server-rendered pages.
 * The package exposes `oauthProviderClient` for browsers, but this Worker has no UI bundler.
 */
export function buildSignedOAuthQuery(search: string | URLSearchParams): string | undefined {
  const params = typeof search === "string" ? new URLSearchParams(search.startsWith("?") ? search.slice(1) : search) : search;
  if (!params.has("sig")) return undefined;
  const signedParameterNames = params.getAll(SIGNED_QUERY_PARAMETER_NAME_PARAM);
  if (signedParameterNames.length === 0) return undefined;
  const allowed = new Set(signedParameterNames);
  const signedParams = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === SIGNED_QUERY_PARAMETER_NAME_PARAM || allowed.has(key)) {
      signedParams.append(key, value);
    }
  }
  return signedParams.toString();
}
export async function readOAuthQuery(
  request: Request,
  auth: AuthInstance,
  parsedForm?: URLSearchParams,
): Promise<OAuthQueryResult> {
  const url = new URL(request.url);
  const params = url.searchParams;

  const explicit = params.get("oauth_query");
  const form =
    parsedForm ??
    (request.method === "POST" || request.method === "PUT" || request.method === "PATCH"
      ? await safeForm(request)
      : undefined);

  const raw =
    (form?.get("oauth_query") ?? "").trim() ||
    (explicit ?? "").trim() ||
    buildSignedOAuthQuery(params) ||
    buildSignedOAuthQuery(form ?? new URLSearchParams()) ||
    "";
  if (!raw) return { ok: false, reason: "Missing signed OAuth query." };

  const secret = await getAuthSecret(auth);
  if (!secret) return { ok: false, reason: "Missing Better Auth secret." };

  const verified = await verifyOAuthQueryParams(raw, secret);
  if (!verified) return { ok: false, reason: "Invalid or tampered OAuth query." };

  return { ok: true, oauthQuery: raw, params: new URLSearchParams(raw) };
}

async function safeForm(request: Request): Promise<URLSearchParams | undefined> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/x-www-form-urlencoded")) return undefined;
  try {
    return new URLSearchParams(await request.clone().text());
  } catch {
    return undefined;
  }
}

export async function getAuthSecret(auth: AuthInstance): Promise<string | undefined> {
  try {
    const ctx = await auth.$context;
    if (typeof ctx?.secret === "string" && ctx.secret.length > 0) return ctx.secret;
  } catch {
    // fall through
  }
  const envSecret = (globalThis as { BETTER_AUTH_SECRET?: string }).BETTER_AUTH_SECRET;
  if (typeof envSecret === "string" && envSecret.length > 0) return envSecret;
  return undefined;
}
export async function readForm(request: Request): Promise<URLSearchParams> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/x-www-form-urlencoded")) return new URLSearchParams();
  return new URLSearchParams(await request.clone().text());
}
export function getCookieHeader(request: Request): string {
  return request.headers.get("cookie") ?? "";
}
export function extractSetCookieHeaders(headers: Headers | undefined): string[] {
  if (!headers) return [];
  const getSetCookie = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === "function") return getSetCookie.call(headers);
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}
export function combineCookieHeader(existing: string, setCookie: string[]): string {
  const cookies = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const name = eq >= 0 ? trimmed.slice(0, eq) : trimmed;
    cookies.set(name, trimmed);
  }
  for (const sc of setCookie) {
    const first = sc.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    const name = eq >= 0 ? first.slice(0, eq) : first;
    cookies.set(name, first);
  }
  return [...cookies.values()].join("; ");
}
export function appendSetCookie(responseHeaders: Headers, setCookie: string[]): void {
  for (const sc of setCookie) {
    responseHeaders.append("set-cookie", sc);
  }
}
export function redirectResponse(url: string, status = 303, setCookie: string[] = []): Response {
  const headers = new Headers({ location: url, "cache-control": "no-store" });
  appendSetCookie(headers, setCookie);
  return new Response(null, { status, headers });
}
export function resultAsRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
export function unwrapHeaders(value: unknown): Headers | undefined {
  const rec = resultAsRecord(value);
  if (rec.headers instanceof Headers) return rec.headers;
  const headers = rec.headers;
  if (isRecord(headers) && typeof (headers as { get?: unknown }).get === "function") {
    return headers as unknown as Headers;
  }
  return undefined;
}
export function unwrapResponse(value: unknown): unknown {
  const rec = resultAsRecord(value);
  return rec.response ?? rec;
}
export function getString(value: unknown, key: string): string | undefined {
  const rec = resultAsRecord(value);
  const v = rec[key];
  return typeof v === "string" ? v : undefined;
}
export function redirectUrlFromResult(value: unknown): string | undefined {
  const rec = resultAsRecord(value);
  if (rec.redirect === true && typeof rec.url === "string") return rec.url;
  if (typeof rec.url === "string") return rec.url;
  const response = unwrapResponse(value);
  const resRec = resultAsRecord(response);
  if (resRec.redirect === true && typeof resRec.url === "string") return resRec.url;
  if (typeof resRec.url === "string") return resRec.url;
  const headers = unwrapHeaders(value);
  const location = headers?.get("location") ?? headers?.get("Location");
  if (typeof location === "string" && location.length > 0) return location;
  if (response instanceof Response) {
    const loc = response.headers.get("location");
    if (loc) return loc;
  }
  return undefined;
}
export function resultStatus(value: unknown): number | undefined {
  const rec = resultAsRecord(value);
  if (typeof rec.status === "number") return rec.status;
  const response = rec.response;
  if (isRecord(response) && typeof response.status === "number") return response.status;
  if (response instanceof Response) return response.status;
  return undefined;
}
export function resultErrorMessage(value: unknown): string | undefined {
  const rec = resultAsRecord(value);
  const response = unwrapResponse(value);
  const resRec = resultAsRecord(response);
  const candidates = [rec, resRec];
  for (const obj of candidates) {
    const err = obj.error;
    if (typeof err === "string" && err) return err;
    if (isRecord(err) && typeof err.message === "string") return err.message;
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}
export function oauthParam(params: URLSearchParams, key: string): string {
  return params.get(key) ?? "";
}
export function oauthScopes(params: URLSearchParams): string[] {
  return oauthParam(params, "scope").split(/\s+/).filter(Boolean);
}
export function oauthResources(params: URLSearchParams): string[] {
  return params.getAll("resource").filter(Boolean);
}
export function noGoogle(): void {
  // Intentionally no-op. Google sign-in is not configured in Step 04.
}