# Step 15 notes

- Live `/mcp` endpoint: `https://learn-mcp-step-15.stockroom-mcp.workers.dev/mcp`
- Worker: `learn-mcp-step-15`, version `6e9120a5-c6c8-4ed1-9b2e-8d5f1726104b`
- Secrets on the Worker (names only, values never read or printed): `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `MCP_RESOURCE_URL`, `DATABASE_URL`
- 2026-12-10: the connector failed with `server_misconfigured` because `MCP_RESOURCE_URL` on the deployed Worker held no value. Fixed with `npx wrangler secret put MCP_RESOURCE_URL --name learn-mcp-step-15` set to `https://learn-mcp-step-15.stockroom-mcp.workers.dev/mcp`. Checked live: `/api/auth/ok` 200, protected-resource metadata 200, authorisation-server metadata 200, `/mcp` 401 `missing authorization header`.
- Durable Objects: `EventHub` (`org:<orgId>:events`) and `UserState` (Step 11)
- Queues: `learn-mcp-step-15-events` (delivery) and `learn-mcp-step-15-events-dlq`; Step 12 queues `learn-mcp-step-15-order-imports` and its DLQ
- KV: `learn-mcp-step-15-kv` (`1c7eedbaae8241359f364e3ae8f81bf7`)
- Neon project `restless-bonus-32000513`, branch `step-15` (`br-snowy-shadow-bdgtlssh`), endpoint `ep-proud-grass-bdqbotpz`
- Database role: `step15_app` (LOGIN, `NOBYPASSRLS`), used by local development and by the Worker `DATABASE_URL`. The Neon-API role `step15_connector` was deleted (see below).
- D1 auth database: shared `learn-mcp-step-04-auth` (`1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0`)
- Workflow: `learn-mcp-step-15-sales-report`

## What Step 15 adds

- The `io.modelcontextprotocol/events` extension with two events: `order.created` and `sales.threshold_reached`.
- Methods: `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`. The server advertises them in `server/discover` under `capabilities.extensions`.
- A transactional outbox (`outbox_events` in Neon): `create_order` writes the order, the event row and the threshold state in one transaction. The event is published to the Queue only after commit.
- `sales.threshold_state` has primary key `(org_id, month)`. The threshold value comes from D1 `company_settings`, the crossing state lives next to the sales it measures, so one event is sent per company per month, even on retries.
- Delivery through `learn-mcp-step-15-events` is idempotent and lease-safe: a row is claimed with `FOR UPDATE SKIP LOCKED`, a stale lease cannot mark the row delivered, and delivery state ends as `delivered` or `failed`.
- The 10-minute cron (`reconcilePendingEvents`) republishes rows that never left the outbox, with a durable org cursor so one busy company cannot starve the rest.
- Webhook delivery: HTTPS only, private/loopback/link-local/IP literals are rejected, redirects are not followed, timeout 5 s, response body capped at 256 KiB, Standard Webhooks HMAC signature with a timestamp, and every request carries the stable event id.
- `list_recent_events` is the fallback tool for clients without the extension.

## Delivery modes: poll and webhook only

The extension defines three delivery modes. Step 15 advertises `poll` and `webhook` only:

- **poll** works on the stateless Worker: the client sends a cursor and the Worker reads the outbox.
- **webhook** works because the Queue consumer makes the outbound call.
- **push** (server-sent events) is not implemented. A stateless Worker holds no long-lived connection, and the study server does not run a Durable Object per client connection. Documented here instead of claimed.

A `null` cursor means "start from now": `events/poll` returns the current head and no history, so a first call never dumps the whole outbox.

## Durable Object choice: company-level `EventHub`

The brief prefers one Durable Object per user. Step 15 uses one per company (`org:<orgId>:events`) instead, for one reason: webhook fan-out must enumerate every subscriber of a company, and a company key gives a single atomic place for that list, with no cross-object scan.

Per-user isolation is still enforced. Each `SubscriptionRecord` stores `userId`, and delivery checks the record's user against the event actor's company membership before it sends anything. Membership and role are re-read from D1 on every call. A removed user loses subscriptions on the next request.

Trade-off: one hot object per company (all subscriptions for that company serialise). At bootcamp scale this is fine. A per-user design would need a company-level index, and index drift is a worse failure mode than a hot object.

## Hyperdrive: BLOCKED

This Cloudflare account already holds the maximum of 10 Hyperdrive configurations. `wrangler hyperdrive create` fails with API error 2019. The `hyperdrive` block is therefore not in `wrangler.jsonc`, and the Worker connects through the `DATABASE_URL` secret, which `src/db.ts` already supports as the shared-database fallback. No paid plan was changed and no existing Hyperdrive or project was deleted.

## The removed `step15_connector` role

**It is no longer used for local development either.** `.dev.vars` pointed at it and it was a member of `neon_superuser`, so it bypassed RLS: with no `app.tenant_id` set it could read every order. Local development now uses the `step15_app` URI.

SQL could not remove the membership. `neondb_owner` is a member of `neon_superuser` with `admin_option = false`, so `GRANT` and `REVOKE` both fail with `permission denied`. The role was deleted from the Neon Console (branch `step-15`, **Roles**, **Delete role**). That is a control-plane action, so it does not need SQL rights. `node scripts/roles.mjs` now lists only `neon_superuser` and `step15_app`; no `step15_connector` row remains.

Migration `0017_connector_nobypassrls.sql` created `step15_app` with SQL (`NOBYPASSRLS`) and granted it the Step 15 tables. Migration `0018_revoke_unused_connector.sql` revoked every grant from `step15_connector` before the delete. Migration `0016_events.sql` now guards its grants with `IF EXISTS`, so a fresh branch still migrates after the role is gone.

## Migrations

`0016_events.sql` (outbox, threshold state, forced RLS), `0017_connector_nobypassrls.sql` (`step15_app`), `0018_revoke_unused_connector.sql`, `0019_revoke_cross_step_grants.sql`. All recorded in `schema_migrations` on the `step-15` branch only.

`0019` removes the grants that `0014` and `0015` (Step 13 files) left for `step07_dedicated_connector`, `step13_connector` and `step14_connector` on this branch, and keeps `step15_app` with data-only rights (no `CREATE`, `TRUNCATE`, `REFERENCES` or `TRIGGER`). Before the migration those roles could read and write Step 15 business tables; after it their table privileges are zero (checked with `has_table_privilege`, not only ACL listings).

## Live connector errors: 2025-era client was rejected

The three failing Claude calls (`list_customers`, `list_recent_events` twice) were not SQL, RLS, role or schema errors. `wrangler tail` on the live Worker shows the Anthropic connector sending `POST /mcp` with `mcp-protocol-version: 2025-11-25`, `user-agent: python-httpx/0.28.1` and **no `authorization` header**, so the auth gate answered 401 and no tool code ran. The same log shows the connector's request was a 2025-era request: `isLegacyRequest()` from `@modelcontextprotocol/server` classifies it as legacy, and the Worker was built with `legacy: "reject"`, which has no legacy handler and therefore refuses such requests.

Fix in `src/index.ts`: `legacy: "stateless"`. The legacy stateless leg uses the same per-request server factory, so the bearer token check, tenant resolution from verified claims and D1 membership, `forTenant` RLS and every tool stay exactly as they were. Nothing is bypassed. Verified server-side path (Workers runtime, real `step-15` branch, real `step15_app`, real company): all three calls return valid empty pages, because that company has no customers and no outbox rows yet.

The client also needed a fresh token: the consent existed, but `oauthRefreshToken` had no rows, so an expired access token could not be refreshed and every call got 401 until the connector was reconnected. That is what the three failing calls hit.

Result after the reconnect on 2026-12-10 (live log, worker version `9b89628f`):

| Call | Time (UTC) | Worker status |
| --- | --- | --- |
| token exchange | 12:10:29 | 200 |
| `list_customers` `{limit:10}` | 12:12:00 | 200, 0 customers |
| `list_recent_events` `{limit:20, name:"sales.threshold_reached"}` | 12:18:44 | 200, 0 events |
| `list_recent_events` `{limit:20}` | 12:18:45 | 200, 0 events |

The connector now sends `mcp-protocol-version: 2026-07-28` with a bearer token, so the legacy leg is not used after a successful sign-in. The empty pages are real: this company has no customers and no outbox rows.

`wrangler.jsonc` now enables `observability`, so a future failing call leaves retained logs instead of needing a live tail session.

## A real bug found by the live run, and fixed

The first live run showed that a second `events/poll` repeated the last event. Cause: the cursor built its timestamp with `new Date(...).toISOString()`, which drops microseconds. PostgreSQL `timestamptz` rows created in the same millisecond compared greater than the truncated cursor, so the row was delivered again.

Fix in `src/events.ts`: the outbox query returns `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USZ')` and the cursor keeps that string. Microsecond precision is preserved end to end. After redeploy, the live run confirmed that the cursor advances and nothing is repeated.

## Tests (executed)

- `npm run typecheck`: passed.
- Unit tests: full suite 19 files / 282 tests passed (`npx vitest run --testTimeout=20000`). `test/step11-submit-rate.spec.ts` still logs one unhandled `pg-cloudflare` socket rejection (it expects a Neon failure in a no-DB environment), so Vitest reports 1 error and exits 1 even though every test passes. This is carried Step 11 test behaviour, not a Step 15 change.
- Real PostgreSQL integration (`tests/integration/step15-events-db.integration.spec.ts`, opt-in with `STEP15_TEST_DATABASE_URL` and `STEP15_TEST_CONNECTOR_URL`): 8/8 passed. These run against the real `step-15` branch with the real `step15_app` role: forced RLS is on the new tables, org A never sees org B, a cross-tenant `INSERT` fails `WITH CHECK`, exactly one threshold event per company-month, and a stale lease cannot mark the row delivered.
- Live HTTP E2E (`scripts/live-verify.mjs`, real OAuth sign-in + consent + PKCE against the deployed Worker): 18/18 checks passed. This includes a real `create_order`, a real `order.created` event that reached the Queue consumer (`delivery_state = delivered`, `attempts = 1`), a real `sales.threshold_reached` event, a second order that did not repeat the threshold event, a cursor poll that returned exactly the new event, and a second poll that returned nothing.
- `wrangler deploy --dry-run` and `wrangler deploy`: passed.

## Not verified live

- Webhook delivery to a real endpoint: only the HTTPS rejection path was tested live. Signing and delivery are covered by unit tests.
- `events/unsubscribe` over live HTTP: covered by unit tests only.
- Claude and ChatGPT: the client support matrix (checked 2026-12-09) lists no Events support in Claude, and webhook-only support in ChatGPT. No widget-level event was seen in either client.
- `push` delivery: not implemented, see above.

## Screenshots

- `claude.png`: pending (client UI, capture by the user)
- `chatgpt.png`: pending (client UI, capture by the user)

## Defence video

- Link: pending (record up to five minutes, add here)

## Three reflections

1. **The outbox is the whole design.** Writing the event in the order's transaction and publishing after commit means a Queue outage can delay an event but never lose it or block the sale. The cron reconcile is what makes that promise real; without it the outbox is only a log.
2. **A cursor is a database value, not a display value.** The microsecond bug came from formatting a timestamp for humans and then comparing it in SQL. The live run caught it; the unit tests could not, because they never touched real `timestamptz` precision.
3. **Infrastructure limits are part of the design.** The Hyperdrive cap and the Neon role ownership rules changed the implementation (DATABASE_URL fallback, `step15_app`). Record each limit with the exact error and the fix. The Hyperdrive cap is still blocked; the role problem was fixed by deleting the role in the Neon Console, because SQL had no rights to change it. This keeps every earlier step working.
