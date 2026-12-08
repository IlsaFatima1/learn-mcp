# Step 11 Notes — Durable Objects

## What this step adds
- `UserState` Durable Object (`src/user-state.ts`) exported from `src/index.ts`.
- Per-user draft order tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`.
- Exact per-user write rate limit: 20 write-tool calls per rolling 60 seconds, enforced before every write tool.
- Durable Object alarm cleanup for abandoned drafts after 24 hours of inactivity.
- Idempotent draft submission (stable draft/order id) so a lost response after Neon persistence does not create a duplicate order.

## Durable Object identity strategy
- The DO name is derived only from verified auth/tenant context: `tenantObjectName(tenant, "state")` => `org:<orgId>:user:<userId>:state`.
- `tenant` comes from `getTenantContext(...)` after `requireMcpAuth` verifies the token and D1 membership is re-checked.
- No tool accepts org/user/object identifiers. Tool schemas do not expose them.
- Same user in different orgs maps to different DO names/IDs. Different users map to different DOs.

## Draft order lifecycle
- `add_to_draft` (write, rate-limited): validates input (Zod + quantity/business constraints), stores/merges line items in the user DO, refreshes `updatedAt`, schedules alarm for `updatedAt + 24h`.
- `view_draft` (read-only, not rate-limited): returns current draft or a clear empty draft response.
- `clear_draft` (write, rate-limited): clears only the current user's draft and deletes alarm/pending submission markers.
- `submit_draft` (write, rate-limited): validates draft has items and required order fields (order_number/customer_id), reserves submission in DO (stable order id `ord-${draftId}`), calls existing `createOrder()` (tenant-scoped, transactional, RLS) with that stable `order_id`, then calls `completeSubmit()` to clear the draft only after Neon persistence succeeds. On failure, draft is kept and pending marker removed so retry is possible.

## Rate-limit design
- Stored in DO storage key `write_timestamps_ms` (rolling window).
- Policy: max 20 write calls per user per rolling 60,000 ms.
- `checkAndConsumeWrite(nowMs)` prunes timestamps older than 60s, rejects when 20 remain, otherwise appends current timestamp and persists. Runs inside `ctx.storage.transaction(...)` and DO single-threaded execution => atomic check-and-increment.
- Rejected requests return `isError: true` with stable code `RATE_LIMITED`, `retryAfterSeconds`, `resetAt`, and message "Do not retry immediately." No business write runs.
- Enforced before every write tool: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `invite_member`, `update_company_playbook`, `remove_member`, `add_policy_document`.
- Read-only tools (including `view_draft`) do not consume the limit.

## Alarm cleanup behavior
- On draft mutation (`addDraftItem` / reserve), DO sets alarm to `updatedAt + 24h`.
- `alarm()` reads draft; if missing, deletes alarm. If draft not expired yet, reschedules (safety for refreshed drafts). If expired, clears draft storage + pending markers + alarm. It never touches Neon orders.
- `clearDraft()` / successful `completeSubmit()` delete draft and alarm.
- Inactive DO after alarm: after cleanup there is no draft and no alarm; the DO instance may be evicted from memory by the runtime. Storage remains durable; in this implementation expired/cleared state leaves no draft/alarm keys (minimal storage). A future request recreates/uses the object by name.

## Idempotency strategy
- Draft has stable `draftId` (UUID) for its lifetime.
- `reserveSubmit()` stores pending submission `{draftId, orderId: ord-${draftId}}`; repeated reserve for same draft returns same orderId.
- `createOrder()` accepts optional `order_id` and is idempotent for stable IDs: checks existing order in tenant transaction; inserts use `ON CONFLICT ... DO NOTHING`; returns existing row when already present.
- If Neon save succeeds but response is lost before `completeSubmit()`, next `submit_draft` re-reserves same draft/orderId, `createOrder()` returns existing order (no duplicate), then `completeSubmit()` clears draft.
- If Neon save fails, `failSubmit()` keeps draft and clears pending marker; user can retry.

## Local setup / test commands
Run from `step-11-durable-objects/`:

```powershell
npm install
npm run typecheck
npm test
npm run build:widgets
npm run deploy -- --dry-run
```

Local dev (requires local Hyperdrive/D1 vars as usual): `npm run dev` (do not deploy).

## Manual infrastructure requirements
- No new Neon migration required (reuses existing business schema; `create_order` uses existing orders/order_items tables).
- Wrangler config adds Step 11 DO binding `USER_STATE` and migration `v1` (`new_sqlite_classes: ["UserState"]`).
- Real HTTP+OAuth E2E against local `wrangler unstable_dev` requires local D1 migrations and local auth env vars; not fully automated here. A local HTTP smoke confirmed unauthenticated `/mcp` returns 401 with auth challenge.
- Do not deploy Step 11 without review.

## Verification evidence (local)
- `npm run typecheck` PASS.
- `npm test` PASS (13 files, 150 tests) including Step 11 DO identity/draft/rate-limit/alarm/submit-state-machine tests and existing regression suites.
- `npm run build:widgets` PASS (orders/sales/order widgets built).
- `npm run deploy -- --dry-run` PASS; output shows `env.USER_STATE (UserState)` Durable Object binding.
- Local real HTTP smoke (`wrangler unstable_dev`, local): unauthenticated POST `/mcp` => 401 with `WWW-Authenticate` present.
- Not run: real Neon connector-runtime RLS integration for Step 11; real authenticated HTTP+OAuth full draft submit against live Neon (blocked by no dedicated E2E script/Neon test env in this run). Step 11 not deployed.