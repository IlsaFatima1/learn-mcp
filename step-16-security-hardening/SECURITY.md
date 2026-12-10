# Step 16: Security model for the Stockroom MCP server

This document is the threat model for the hardened server in `step-16-security-hardening/`,
each risk's fix, and the test that proves it. It follows the Step 16 brief:
tokens, least privilege, elicitation confirmations, input validation, output
handling, prompt injection, secrets, rate limits and audit logs.

Tests are in `test/step16-security.spec.ts` (23 tests) plus the inherited
regression suites named in each row. All are local workerd/vitest tests, not a
deployed-client E2E.

## 1. What we protect (assets)

| Asset | Where it lives |
| --- | --- |
| Tenant business data (orders, customers, products, policy text, reports) | Neon Postgres, row-level security by `org_id` |
| Identity and membership (users, companies, roles, invitations) | D1 auth database |
| Draft orders and rate counters | Per-user Durable Objects named `org:<orgId>:user:<userId>:...` |
| Import jobs, reports and task events | Queues, Workflows, Tasks (tenant envelope on every message) |
| Access tokens, `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, DB credentials | Client / Wrangler secrets, never code or logs |
| Audit trail | D1 `audit_log` (tool, outcome, duration; no arguments or PII) |
| Widget code and skill text shown in the chat | `ui://` MCP App resources |

## 2. Who might attack (actors)

- **A malicious tenant user**: a legitimate member who tries to read another
  company's data, escalate to admin, or make a destructive tool run without
  approval.
- **A cross-tenant attacker with a valid account**: guesses ids, injects a
  company name into data, or replays a confirmation.
- **A stolen or mis-issued token holder**: replays a token at the wrong server
  or after removal from the company.
- **A data author**: someone who can write customer names, policy documents,
  CSV files or event payloads and tries to smuggle instructions to the model.
- **A compromised client or widget**: sends crafted arguments, oversized
  payloads or hostile Origin headers.
- **An abuser**: floods tools to run up cost.

## 3. Trust boundaries and entry points

1. `/mcp` HTTP (OAuth bearer token) -> SDK auth helper -> our second claim check
   -> `getTenantContext` (membership + role + scopes) -> tool wrapper.
2. Tool arguments: untrusted, validated by the tool's Zod schema, never used as
   company/user identity.
3. Tool results: tenant data is untrusted output; the model may be steered by it.
4. Queue consumer / Workflow / cron: background entry points that carry a
   tenant envelope, re-checked against the database before consequential work.
5. OAuth pages (`/sign-in`, `/sign-up`, `/consent`, `/api/auth/*`): browser
   surface, HTML escaped, Origin/trustedOrigins checked by Better Auth.
6. Durable Objects: named only from verified tenant + user ids.

## 4. Ranked risks, fixes and the tests that prove them

| # | Risk | Fix | Test |
| --- | --- | --- | --- |
| R1 | A token minted for another MCP server is replayed here | Audience pinned to `MCP_RESOURCE_URL` (SDK helper + our own `validateTokenClaims`); 401 with `WWW-Authenticate` | `validateTokenClaims` wrong-audience test; unauthenticated `/mcp` 401 test |
| R2 | A token from another issuer, or an expired token | Issuer must equal `BETTER_AUTH_URL`; `exp`/`nbf` checked with 30s skew; JWKS signature check by the SDK | `wrong_issuer`, `expired`, `missing_expiry`, `not_yet_valid` tests |
| R3 | A valid token is used for a tool it was not granted | Scopes per tool: `mcp:read` for read-only tools, `mcp:write` for every mutating tool; `mcp:read` only when a token carries no tool scope; role checks stay separate | read-only token refused `clear_draft` with `FORBIDDEN_SCOPE`, still allowed `view_draft` |
| R4 | A destructive action runs without the user's approval | `remove_member`, `add_policy_document`, `approve_report` require confirmation: form elicitation with an exact typed word, or the two-call fallback with a sealed token | elicitation accept/decline/wrong-text tests; fallback success test |
| R5 | `requestState`/confirmation token is tampered with, replayed, or reused by another company/user, or expires | SDK `createRequestStateCodec` HMAC-SHA256 with `CONFIRMATION_SECRET`, 5-minute TTL, bound to company, user, tool, argument hash and OAuth client; every mismatch is refused before the action | changed-arguments, tampered-token, expired-codec, cross-company and wrong-text tests |
| R6 | Injected instructions in tenant text turn a read into a write | All tool output from tenant data is marked untrusted; instruction-like text is flagged (never echoed back); tools only act on validated arguments, and no tool takes instructions from data | hostile company name test: `WARNING` is returned, member count unchanged, no write in `audit_log` |
| R7 | A user reads another company's rows by guessing ids | Company comes only from verified claims/membership; every query pins `org_id = $1`; Neon RLS is forced with `app.tenant_id` set per transaction via `forTenant` | inherited `tests/tenancy/cross-tenant.spec.ts`, `test/step07.spec.ts` (guessed ids return empty, no existence leak) |
| R8 | An injected company name or shared cache leaks one company's data to another | No company id is accepted as input; KV keys start `org:<orgId>`; skill list/read results are `cacheScope: private` | hostile company name test; inherited `test/step10.spec.ts`, `test/step07.spec.ts` |
| R9 | A user removed or demoted mid-job still completes a consequential action | Queue consumer and Workflow re-resolve membership and role from the database before each consequential step (removal refuses the import/report; approver demotion refuses publication) | inherited `test/step12-imports.spec.ts` (removed user refused), `test/step13-reports.spec.ts` (starter removed, approver demoted) |
| R10 | Oversized or malformed input reaches a handler | Tight Zod schemas (lengths, ranges, enums, date and id formats, CSV byte cap) validated by the SDK before the callback | validation test: `limit 0/51`, bad date, 300 KB CSV, 200-char import id all rejected |
| R11 | Secrets appear in code, logs, errors or tool results | Secrets only from Wrangler secrets; `safeErrorMessage` redacts connection strings; `get_environment_info` returns no secret; audit rows store no arguments | environment-info test (no `postgres://`, no secret value, no `password=`); audit-row test |
| R12 | Abuse and runaway cost | Per-user Durable Object limits: 20 writes/min (inherited) and 120 reads/min (new), separate counters per user and company | inherited `test/step11-rate-limit-alarm.spec.ts` + `test/step11-submit-rate.spec.ts` |
| R13 | DNS rebinding / a hostile browser Origin calls `/mcp` | Origin allow-list (configured app origin, localhost only in local dev); absent Origin allowed for non-browser clients; 403 otherwise | `checkOrigin` unit tests and a foreign-Origin `/mcp` 403 test |
| R14 | Response headers enable sniffing, framing or caching | `nosniff`, `no-referrer`, `no-store`, CSP with `frame-ancestors 'none'` and `form-action 'self'` for HTML, `X-Frame-Options: DENY`, HSTS on https | header unit test; 401/403 header checks |
| R15 | Widget text is rendered as code (XSS) | Widgets are React and render tenant text as text nodes; there is no `dangerouslySetInnerHTML`/`innerHTML` in `src/widgets/`. Widgets only receive already tenant-scoped payloads and never make authorization decisions | manual review of `src/widgets/*.tsx` (no automated DOM test in this step) |
| R16 | No record of who did what | Every tool call writes an audit row (org, user, tool, outcome, duration, request id) through the tool wrapper; failures never change the tool result; rows expire after `AUDIT_RETENTION_DAYS` (90) | audit-row test for `view_draft:ok` and `clear_draft:forbidden` |
| R17 | Database errors leak connection strings to the model | `safeErrorMessage` redacts URLs and passwords on every tool error and in workflow failure reasons | inherited `test/step06.spec.ts` leak tests |

## 5. Tenant isolation summary

- Company, user and role are resolved once per request in `getTenantContext`
  from the verified token and re-read from D1; no tool accepts a company or
  user id.
- Neon access goes through `forTenant`, which sets `app.tenant_id` for one
  transaction only; queries also pin `org_id = $1`, so RLS and the explicit
  filter are two independent guards.
- KV keys, Durable Object names, queue messages, Workflow params and tasks all
  start from the verified tenant ids.
- Background work re-checks the current membership and role right before a
  consequential action, and jobs with no person behind them (the cron
  reconciler) run under a `system-reconciler` identity with no membership
  impersonation.
- Confirmation state is sealed with the company and user in the payload; a
  replay from another company or user is refused (tested).

## 6. Secrets and rotation

| Secret | Used for | Rotation |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | session/JWT signing | Rotate in Wrangler; existing sessions and tokens become invalid and users reconnect. Must match other Workers sharing the auth D1 database. |
| `CONFIRMATION_SECRET` | HMAC key for sealed confirmations | Rotate independently; outstanding confirmations (5 min TTL) stop verifying and are refused, which is safe. 32+ random bytes, never equal to `BETTER_AUTH_SECRET`. |
| `BETTER_AUTH_URL`, `MCP_RESOURCE_URL` | issuer and audience | Change together with the deployment URL; tokens for the old audience are refused. |
| `DATABASE_URL` / Hyperdrive config | Neon access | Rotate the Neon role password and update the local `.dev.vars` and Hyperdrive config; never commit either. |
| `TENANT_DB_BINDINGS` | allow-list of dedicated Hyperdrive bindings | Not a secret, but it is a security list: never add another step's binding. |

Never commit `.dev.vars`; only `.dev.vars.example` (names and placeholders) is
committed. `wrangler secret put <NAME> --name learn-mcp-step-16` sets secrets.

## 7. Confirmation policy

Confirmed (destructive/irreversible): `remove_member`, `add_policy_document`
(replaces an existing document), `approve_report` (publishes permanently).

Not confirmed, with reasons: `create_order`, `submit_draft`, `bulk_import_orders`
are additive and explicit; `clear_draft` only discards the caller's own
unsubmitted draft in their own Durable Object (annotated non-destructive);
`recover_import` is idempotent reconciliation; `update_company_settings`,
`invite_member` and `update_company_playbook` are admin-only but reversible.

## 8. Residual risks (not solved by this step)

- **Model-level prompt injection** cannot be fully prevented by a server. The
  server limits the blast radius (no tool takes instructions from data, writes
  need explicit arguments, destructive tools need human confirmation), but a
  manipulated model can still choose to call a tool with arguments it invents.
  The user confirmation on destructive tools is the backstop.
- **Bearer-token theft**: tokens are not sender-constrained (no DPoP); the
  mitigations are short expiry, audience pinning and per-request membership
  re-checks, not proof against a stolen token.
- **The two-call fallback token is visible to the model** in the first result.
  It is bound to company/user/tool/arguments and expires, but a model could
  replay it; use elicitation-capable clients for a human in the loop.
- **Audit log is best effort**: a D1 failure does not block tools, and an
  actor with database access could delete rows (retention is 90 days).
- **Rate limits are per Durable Object**, not global: they bound a single
  user's abuse, not a distributed attack.
- **SSRF**: the server never fetches a URL supplied by a tool caller
  (`sourceUri` is stored, not fetched). Client metadata URL fetching during
  dynamic client registration is done by Better Auth, outside this step's code.
- **Hosted infrastructure**: Cloudflare edge protections, WAF rules and a
  specialist security review are recommended before a large client launch;
  this step covers the server's own checks.
