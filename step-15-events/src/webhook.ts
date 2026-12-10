/**
 * Step 15: webhook destination rules and Standard Webhooks signatures.
 *
 * Cloudflare does NOT block SSRF for `fetch()` from a Worker, so this module
 * does the checks itself: https only, no IP literals, no localhost, no private,
 * loopback, link-local, reserved or internal hostnames, and no redirects.
 */

export type UrlValidation = { ok: true; url: URL } | { ok: false; reason: string };

const ALLOWED_PORTS = new Set(["", "443"]);

function isIpLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) return true;
  return bare.includes(":");
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".private",
];

/**
 * Validate a callback URL. Called at subscribe time AND again at delivery time,
 * so a hostname cannot be swapped for an internal one after registration.
 */
export function validateWebhookUrl(raw: unknown): UrlValidation {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, reason: "url is required" };
  if (raw.length > 2048) return { ok: false, reason: "url is too long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "url is not a valid absolute URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "url must use https" };
  if (url.username || url.password) return { ok: false, reason: "url must not contain credentials" };
  if (!ALLOWED_PORTS.has(url.port)) return { ok: false, reason: "url must use the default https port" };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, reason: "url has no host" };
  if (host === "localhost" || host === "localhost.localdomain") return { ok: false, reason: "localhost is not allowed" };
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "internal hostnames are not allowed" };
  }
  if (host === "metadata.google.internal" || host.startsWith("metadata.")) {
    return { ok: false, reason: "metadata hostnames are not allowed" };
  }
  if (isIpLiteral(host)) {
    // A literal IPv4/IPv6 address is either private (blocked) or a DNS-rebinding
    // risk (an address can move). Require a real hostname.
    return { ok: false, reason: "IP literal hosts are not allowed" };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && isPrivateIpv4(host)) {
    return { ok: false, reason: "private addresses are not allowed" };
  }
  if (!host.includes(".")) return { ok: false, reason: "url must use a public hostname" };
  return { ok: true, url };
}

/** A Standard Webhooks secret: `whsec_` + base64 of 24-64 random bytes. */
export function isValidWebhookSecret(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  if (!raw.startsWith("whsec_")) return false;
  const body = raw.slice("whsec_".length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  try {
    const bytes = base64ToBytes(body).length;
    return bytes >= 24 && bytes <= 64;
  } catch {
    return false;
  }
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Standard Webhooks signature: `v1,<base64(HMAC-SHA256(secret, id.ts.body))>`.
 * The secret is the base64-decoded bytes after the `whsec_` prefix.
 */
export async function signWebhook(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const keyBytes = base64ToBytes(secret.slice("whsec_".length));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signedContent = `${webhookId}.${timestamp}.${body}`;
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedContent));
  return `v1,${bytesToBase64(new Uint8Array(signature))}`;
}

/** Message id for one delivery attempt; retries keep it, the timestamp changes. */
export function newWebhookMessageId(): string {
  return `msg_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * POST one signed event. Redirects are not followed, the call is time-limited,
 * and a body over the cap is refused before parsing.
 */
export async function deliverWebhook(input: {
  url: string;
  secret: string;
  subscriptionId: string;
  webhookId: string;
  body: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; error: string | null }> {
  if (input.body.length > 256 * 1024) {
    return { ok: false, status: 0, error: "payload_too_large" };
  }
  const checked = validateWebhookUrl(input.url);
  if (!checked.ok) return { ok: false, status: 0, error: `unsafe_url:${checked.reason}` };

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signWebhook(input.secret, input.webhookId, timestamp, input.body);
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const response = await doFetch(checked.url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "user-agent": "learn-mcp-step-15-events/1.0",
        "webhook-id": input.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signature,
        "x-mcp-subscription-id": input.subscriptionId,
      },
      body: input.body,
      signal: AbortSignal.timeout(input.timeoutMs ?? 5000),
    });
    const text = await response.text().catch(() => "");
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: response.status, error: "redirect_not_followed" };
    }
    if (!response.ok) {
      return { ok: false, status: response.status, error: `http_${response.status}:${text.slice(0, 200)}` };
    }
    return { ok: true, status: response.status, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 0, error: message.slice(0, 200) };
  }
}
