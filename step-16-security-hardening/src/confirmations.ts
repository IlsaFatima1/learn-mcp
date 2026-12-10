import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "./tenant";

/**
 * Step 16: approvals for destructive or irreversible tools.
 *
 * Two paths, one sealed state:
 * - Clients that support elicitation get an `input_required` result with a
 *   form-mode elicitation. The user must type an exact word (an email, a
 *   report id, ...) to approve.
 * - Clients without elicitation get a two-call fallback: the first call
 *   returns the summary plus a sealed `confirmation_token`, and the second
 *   call must send that token back.
 *
 * `requestState`/`confirmation_token` round-trips through the client, so it is
 * attacker-controlled input: it is HMAC-sealed by the SDK codec and bound to
 * the company, user, tool, arguments and a short expiry. A retry that is
 * missing, changed, expired, replayed by another user or another company is
 * refused before the tool does anything.
 */

export const CONFIRMATION_TTL_SECONDS = 300;

export type ConfirmationPayload = {
  v: 1;
  orgId: string;
  userId: string;
  tool: string;
  argsHash: string;
  nonce: string;
};

function confirmationSecret(): string {
  const secret = (env as unknown as Record<string, unknown>).CONFIRMATION_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error(
      "CONFIRMATION_SECRET is not configured (32+ characters). Destructive tools are refused until it is set: npx wrangler secret put CONFIRMATION_SECRET --name <worker-name>.",
    );
  }
  return secret;
}

let cachedCodec: RequestStateCodec<ConfirmationPayload> | null = null;

/** One codec per isolate, keyed by CONFIRMATION_SECRET (a Wrangler secret). */
export function getConfirmationCodec(): RequestStateCodec<ConfirmationPayload> {
  cachedCodec ??= createRequestStateCodec<ConfirmationPayload>({
    key: confirmationSecret(),
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    // Extra context binding: a state minted for one OAuth client is refused
    // when echoed by another. Tenant/user binding lives in the signed payload.
    bind: (ctx: ServerContext) => `client:${ctx.http?.authInfo?.clientId ?? ""}`,
  });
  return cachedCodec;
}

/** Deterministic JSON (sorted keys) so the same arguments always hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

/**
 * Hash exactly what the user is approving. `confirmation_token` is transport
 * state for the fallback path, not part of the approved action, so it is
 * excluded; every other argument is included.
 */
export async function hashConfirmationArgs(args: unknown): Promise<string> {
  const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const { confirmation_token: _ignored, ...rest } = input;
  void _ignored;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(rest)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const confirmAnswerSchema = z.object({ confirm: z.string().min(1).max(200) });

export type ConfirmationRequest = {
  ctx: ServerContext;
  tenant: Pick<TenantContext, "orgId" | "userId">;
  tool: string;
  args: unknown;
  /** Exact word the user must type (compared case-insensitively). */
  expected: string;
  /** Plain-language description of what will happen. */
  summary: string;
  /** Whether the connected client declared elicitation support. */
  clientSupportsElicitation: boolean;
  /** Sealed token from the two-call fallback (clients without elicitation). */
  confirmationToken?: string;
};

export type ConfirmationGate =
  | { kind: "approved" }
  | { kind: "pending"; result: CallToolResult | InputRequiredResult }
  | { kind: "refused"; message: string };

function refusal(message: string): ConfirmationGate {
  return { kind: "refused", message: `${message} Nothing was changed.` };
}

function normalizeAnswer(value: string): string {
  return value.trim().toLowerCase();
}

/** Run one destructive action's approval gate. */
export async function guardDestructiveAction(request: ConfirmationRequest): Promise<ConfirmationGate> {
  const argsHash = await hashConfirmationArgs(request.args);
  const rawState = request.ctx.mcpReq.requestState?.();
  const fallbackToken = request.confirmationToken ?? "";

  let payload: ConfirmationPayload | null = null;
  let fromFallbackToken = false;

  if (rawState !== undefined && rawState !== null) {
    // The SDK requestState.verify hook has already checked the MAC and expiry.
    payload = rawState as ConfirmationPayload;
  } else if (fallbackToken) {
    try {
      payload = await getConfirmationCodec().verify(fallbackToken, request.ctx);
      fromFallbackToken = true;
    } catch {
      return refusal("The confirmation token is invalid, changed or expired.");
    }
  } else if (request.ctx.mcpReq.inputResponses && Object.keys(request.ctx.mcpReq.inputResponses).length > 0) {
    return refusal("The confirmation state is missing, so the answer cannot be trusted.");
  }

  if (payload) {
    if (!payload || typeof payload !== "object" || payload.v !== 1) return refusal("The confirmation state is malformed.");
    if (payload.orgId !== request.tenant.orgId || payload.userId !== request.tenant.userId) {
      return refusal("This confirmation belongs to a different company or user.");
    }
    if (payload.tool !== request.tool) {
      return refusal("This confirmation was issued for a different tool.");
    }
    if (payload.argsHash !== argsHash) {
      return refusal("The arguments changed since this confirmation was requested.");
    }

    if (fromFallbackToken) {
      // The sealed token itself is the proof for clients that cannot elicit.
      return { kind: "approved" };
    }

    const answer = acceptedContent(request.ctx.mcpReq.inputResponses, "confirm", confirmAnswerSchema);
    if (!answer) {
      return refusal("The confirmation was declined, cancelled or not returned.");
    }
    if (normalizeAnswer(answer.confirm) !== normalizeAnswer(request.expected)) {
      return refusal(`The confirmation text did not match. Type "${request.expected}" exactly.`);
    }
    return { kind: "approved" };
  }

  // No state yet: mint one and ask. Elicitation when the client supports it,
  // otherwise the two-call fallback.
  let requestState: string;
  try {
    requestState = await getConfirmationCodec().mint(
      {
        v: 1,
        orgId: request.tenant.orgId,
        userId: request.tenant.userId,
        tool: request.tool,
        argsHash,
        nonce: crypto.randomUUID(),
      },
      request.ctx,
    );
  } catch {
    return refusal("Confirmations are not configured on this server.");
  }

  if (request.clientSupportsElicitation) {
    const result = inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message: `${request.summary} Type "${request.expected}" to confirm. This action cannot be undone.`,
          requestedSchema: {
            type: "object" as const,
            properties: {
              confirm: {
                type: "string" as const,
                title: "Confirmation",
                description: `Type ${request.expected} to confirm.`,
                minLength: 1,
                maxLength: 200,
              },
            },
            required: ["confirm"],
          },
        }),
      },
      requestState,
    });
    return { kind: "pending", result };
  }

  const minutes = Math.round(CONFIRMATION_TTL_SECONDS / 60);
  return {
    kind: "pending",
    result: {
      // A normal result, not an error of the tool's own: the action simply
      // has not run yet. `isError` keeps the output schema from rejecting a
      // result that has no business payload.
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `CONFIRMATION REQUIRED: ${request.summary}\n` +
            `Nothing was changed. This client does not support elicitation, so call ${request.tool} again with the same arguments plus confirmation_token set to the sealed token below (expires in ${minutes} minutes).\n` +
            `confirmation_token: ${requestState}\n` +
            "The token is sealed to this company, user, tool and arguments; a changed, expired or replayed token is refused.",
        },
      ],
    },
  };
}

/** True when the connected client declared form-mode elicitation. */
export function clientSupportsElicitation(server: { getClientCapabilities?: () => { elicitation?: unknown } | undefined }): boolean {
  const capabilities = server.getClientCapabilities?.();
  return Boolean(capabilities?.elicitation);
}
