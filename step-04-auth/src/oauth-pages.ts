import { env } from "cloudflare:workers";
import {
  combineCookieHeader,
  errorPage,
  escapeHtml,
  extractSetCookieHeaders,
  getCookieHeader,
  hiddenOAuthQuery,
  htmlPage,
  oauthParam,
  oauthResources,
  oauthScopes,
  readForm,
  readOAuthQuery,
  redirectResponse,
  redirectUrlFromResult,
  resultErrorMessage,
  resultStatus,
  unwrapHeaders,
  type AuthInstance,
} from "./oauth-ui";

function oauthQueryHref(path: string, oauthQuery: string): string {
  return oauthQuery ? `${path}?oauth_query=${encodeURIComponent(oauthQuery)}` : path;
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validatePassword(password: string): string | null {
  if (password.length < 8) return "Password must be at least 8 characters.";
  if (password.length > 128) return "Password must be at most 128 characters.";
  return null;
}

export function signInPage(oauthQuery: string, error?: string, values?: { email?: string }, success?: string): Response {
  const hidden = hiddenOAuthQuery(oauthQuery);
  const errorHtml = error ? `<p class="error">${escapeHtml(error)}</p>` : "";
  const successHtml = success ? `<p class="hint" style="color:#166534">${escapeHtml(success)}</p>` : "";
  const email = values?.email ?? "";
  return htmlPage(
    "Sign in to Stockroom",
    `${errorHtml}${successHtml}<p>Sign in to continue to Stockroom. No third-party social sign-in is used.</p>
<form method="POST" action="/sign-in">
  ${hidden}
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}" />
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required />
  <button type="submit">Sign in</button>
</form>
<p class="hint">Need an account? <a href="${escapeHtml(oauthQueryHref("/sign-up", oauthQuery))}">Create account</a></p>`,
  );
}

export function signUpPage(
  oauthQuery: string,
  error?: string,
  values?: { name?: string; email?: string },
  success?: string,
): Response {
  const hidden = hiddenOAuthQuery(oauthQuery);
  const errorHtml = error ? `<p class="error">${escapeHtml(error)}</p>` : "";
  const successHtml = success ? `<p class="hint" style="color:#166534">${escapeHtml(success)}</p>` : "";
  const name = values?.name ?? "";
  const email = values?.email ?? "";
  return htmlPage(
    "Create account",
    `${errorHtml}${successHtml}<p>Create your Stockroom account to continue. No third-party social sign-in is used.</p>
<form method="POST" action="/sign-up">
  ${hidden}
  <label for="name">Full name</label>
  <input id="name" name="name" type="text" autocomplete="name" required value="${escapeHtml(name)}" />
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}" />
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="new-password" required minlength="8" />
  <label for="confirmPassword">Confirm password</label>
  <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" required minlength="8" />
  <button type="submit">Create account</button>
</form>
<p class="hint">Already have an account? <a href="${escapeHtml(oauthQueryHref("/sign-in", oauthQuery))}">Sign in</a></p>`,
  );
}

export async function handleSignIn(request: Request, auth: AuthInstance): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    const url = new URL(request.url);
    const hasQuery = url.searchParams.has("oauth_query") || url.searchParams.has("sig") || url.searchParams.has("client_id");
    const query = await readOAuthQuery(request, auth);
    if (hasQuery && !query.ok) return errorPage("Sign in", query.reason, 400);
    const success = url.searchParams.get("sign-in") === "success" ? "Signed in successfully." : undefined;
    return signInPage(query.ok ? query.oauthQuery : "", undefined, undefined, success);
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await readForm(request);
  const query = await readOAuthQuery(request, auth, form);
  const rawQuery = (form.get("oauth_query") ?? "").trim();
  const oauthQuery = query.ok ? query.oauthQuery : rawQuery;
  const email = (form.get("email") ?? "").trim();
  const password = form.get("password") ?? "";

  if (!email || !password) return signInPage(oauthQuery, "Email and password are required.", { email });
  if (!isValidEmail(email)) return signInPage(oauthQuery, "Enter a valid email address.", { email });
  if (rawQuery && !query.ok) return errorPage("Sign in", query.reason, 400);

  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  const cookie = getCookieHeader(request);
  if (cookie) headers.set("cookie", cookie);

  let result: unknown;
  try {
    result = await auth.api.signInEmail?.({
      body: { email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) },
      headers,
      returnHeaders: true,
      returnStatus: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sign-in failed.";
    return signInPage(oauthQuery, message, { email });
  }

  const setCookie = extractSetCookieHeaders(unwrapHeaders(result));
  const status = resultStatus(result);
  if ((status && status >= 400) || !setCookie.length) {
    return signInPage(oauthQuery, resultErrorMessage(result) || "Invalid email or password.", { email });
  }

  const existingCookie = combineCookieHeader(cookie, setCookie);
  if (oauthQuery) {
    try {
      const continueHeaders = new Headers({ accept: "application/json", "content-type": "application/json" });
      if (existingCookie) continueHeaders.set("cookie", existingCookie);
      const continuation = await auth.api.oauth2Continue?.({
        body: { oauth_query: oauthQuery, postLogin: true },
        headers: continueHeaders,
        returnHeaders: true,
        returnStatus: true,
      });
      const continuationSetCookie = [...setCookie, ...extractSetCookieHeaders(unwrapHeaders(continuation))];
      const redirectTo = redirectUrlFromResult(continuation);
      if (redirectTo) return redirectResponse(redirectTo, 303, continuationSetCookie);
      return errorPage("Sign in", "OAuth continuation failed. Restart authorization to approve permissions.", 400);
    } catch (error) {
      const message = error instanceof Error ? error.message : "OAuth continuation failed.";
      return errorPage("Sign in", `${message} Restart authorization to approve permissions.`, 400);
    }
  }

  return redirectResponse("/sign-in?sign-in=success", 303, setCookie);
}

export async function handleSignUp(request: Request, auth: AuthInstance): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    const url = new URL(request.url);
    const hasQuery = url.searchParams.has("oauth_query") || url.searchParams.has("sig") || url.searchParams.has("client_id");
    const query = await readOAuthQuery(request, auth);
    if (hasQuery && !query.ok) return errorPage("Create account", query.reason, 400);
    return signUpPage(query.ok ? query.oauthQuery : "");
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await readForm(request);
  const query = await readOAuthQuery(request, auth, form);
  const rawQuery = (form.get("oauth_query") ?? "").trim();
  const oauthQuery = query.ok ? query.oauthQuery : rawQuery;
  const name = (form.get("name") ?? "").trim();
  const email = (form.get("email") ?? "").trim();
  const password = form.get("password") ?? "";
  const confirmPassword = form.get("confirmPassword") ?? "";
  const values = { name, email };

  if (!name || !email || !password || !confirmPassword) {
    return signUpPage(oauthQuery, "All fields are required.", values);
  }
  if (!isValidEmail(email)) {
    return signUpPage(oauthQuery, "Enter a valid email address.", values);
  }
  const passwordError = validatePassword(password);
  if (passwordError) {
    return signUpPage(oauthQuery, passwordError, values);
  }
  if (password !== confirmPassword) {
    return signUpPage(oauthQuery, "Passwords do not match.", values);
  }
  if (rawQuery && !query.ok) return errorPage("Create account", query.reason, 400);

  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  const cookie = getCookieHeader(request);
  if (cookie) headers.set("cookie", cookie);

  let result: unknown;
  try {
    result = await auth.api.signUpEmail?.({
      body: { email, password, name, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) },
      headers,
      returnHeaders: true,
      returnStatus: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Registration failed.";
    return signUpPage(oauthQuery, message, values);
  }

  const setCookie = extractSetCookieHeaders(unwrapHeaders(result));
  const status = resultStatus(result);
  if ((status && status >= 400) || !setCookie.length) {
    return signUpPage(oauthQuery, resultErrorMessage(result) || "Registration failed. Please check your details and try again.", values);
  }

  const existingCookie = combineCookieHeader(cookie, setCookie);
  if (oauthQuery) {
    try {
      const continueHeaders = new Headers({ accept: "application/json", "content-type": "application/json" });
      if (existingCookie) continueHeaders.set("cookie", existingCookie);
      const continuation = await auth.api.oauth2Continue?.({
        body: { oauth_query: oauthQuery, created: true },
        headers: continueHeaders,
        returnHeaders: true,
        returnStatus: true,
      });
      const continuationSetCookie = [...setCookie, ...extractSetCookieHeaders(unwrapHeaders(continuation))];
      const redirectTo = redirectUrlFromResult(continuation);
      if (redirectTo) return redirectResponse(redirectTo, 303, continuationSetCookie);
      // Never silently finish sign-up without OAuth continuation + consent.
      return errorPage("Create account", "OAuth continuation failed. Restart authorization to approve permissions.", 400);
    } catch (error) {
      const message = error instanceof Error ? error.message : "OAuth continuation failed.";
      return errorPage("Create account", `${message} Restart authorization to approve permissions.`, 400);
    }
  }

  return redirectResponse("/sign-in?sign-in=success", 303, setCookie);
}

export async function handleConsent(request: Request, auth: AuthInstance): Promise<Response> {
  const form = request.method === "POST" ? await readForm(request) : undefined;
  const query = await readOAuthQuery(request, auth, form);
  if (!query.ok) return errorPage("Consent", query.reason, 400);

  const oauthQuery = query.oauthQuery;
  const params = query.params;

  if (request.method === "POST") {
    const postForm = form ?? new URLSearchParams();
    const effectiveQuery = (postForm.get("oauth_query") ?? "").trim() || oauthQuery;

    // Verify the signed OAuth query server-side before granting consent.
    // Never reconstruct, decode, modify, regenerate, or re-sign the query.
    const verifiedEffective =
      effectiveQuery === oauthQuery
        ? query.ok
        : await verifyOAuthQueryEffective(effectiveQuery, auth);

    if (!query.ok || !verifiedEffective) {
      return errorPage("Consent", "Invalid or tampered OAuth query.", 400);
    }

    const accept = postForm.get("accept") === "true";
    const scope = postForm.get("scope")?.trim() || undefined;
    const claims = postForm.get("claims")?.trim() || undefined;
    const headers = new Headers({ accept: "application/json", "content-type": "application/json" });
    const cookie = getCookieHeader(request);
    if (cookie) headers.set("cookie", cookie);

    try {
      const result = await auth.api.oauth2Consent?.({
        body: { accept, oauth_query: effectiveQuery, scope, claims },
        headers,
        returnHeaders: true,
        returnStatus: true,
      });

      const setCookie = extractSetCookieHeaders(unwrapHeaders(result));
      const redirectTo = redirectUrlFromResult(result);
      if (redirectTo) return redirectResponse(redirectTo, 303, setCookie);

      const status = resultStatus(result);
      if (status && status >= 400) {
        return errorPage("Consent", resultErrorMessage(result) || "Consent request failed.", status);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Consent request failed.";
      return errorPage("Consent", message, 400);
    }

    return htmlPage("Consent", `<p>Consent recorded.</p>`);
  }

  // Verify signed OAuth query server-side before displaying client details.
  const clientId = oauthParam(params, "client_id");
  let clientName = clientId;
  let clientUri = "";
  let redirectUri = oauthParam(params, "redirect_uri");
  if (clientId) {
    try {
      const row = await env.DB.prepare(
        "SELECT clientId, name, uri, redirectUris FROM oauthClient WHERE clientId = ? LIMIT 1",
      ).bind(clientId).first<{ clientId: string; name?: string | null; uri?: string | null; redirectUris?: string | null }>();
      if (row?.name) clientName = row.name;
      if (row?.uri) clientUri = row.uri;
      if (!redirectUri && row?.redirectUris) {
        try {
          const uris = JSON.parse(row.redirectUris) as string[];
          redirectUri = uris[0] ?? "";
        } catch { /* ignore */ }
      }
    } catch { /* display registered client details only when verified */ }
  }

  const scopes = oauthScopes(params);
  const resources = oauthResources(params);
  const scopeValue = scopes.join(" ");
  const hidden = hiddenOAuthQuery(oauthQuery);
  const resourceValue = oauthParam(params, "resource");

  return htmlPage(
    "Consent",
    `<p>Allow <strong>${escapeHtml(clientName)}</strong> to access your Stockroom account?</p>
<div class="client">
  <div><strong>Client ID:</strong> ${escapeHtml(clientId)}</div>
  ${clientUri ? `<div><strong>Client:</strong> ${escapeHtml(clientUri)}</div>` : ""}
  ${redirectUri ? `<div><strong>Redirect:</strong> ${escapeHtml(redirectUri)}</div>` : ""}
  ${resourceValue ? `<div><strong>Resource:</strong> ${escapeHtml(resourceValue)}</div>` : ""}
  ${resources.length ? `<div class="scope">Resources: ${escapeHtml(resources.join(", "))}</div>` : ""}
</div>
<p class="scope">Scopes: ${escapeHtml(scopeValue || "(none)")}</p>
<form method="POST" action="/consent">
  ${hidden}
  <input type="hidden" name="scope" value="${escapeHtml(scopeValue)}" />
  <div class="actions">
    <button type="submit" name="accept" value="true">Allow</button>
    <button type="submit" name="accept" value="false">Deny</button>
  </div>
</form>`,
  );
}

async function verifyOAuthQueryEffective(oauthQuery: string, auth: AuthInstance): Promise<boolean> {
  // Delegate to readOAuthQuery on a synthetic GET request carrying `oauth_query`.
  const url = `http://local.invalid/consent?oauth_query=${encodeURIComponent(oauthQuery)}`;
  const result = await readOAuthQuery(new Request(url, { method: "GET" }), auth);
  return result.ok;
}
