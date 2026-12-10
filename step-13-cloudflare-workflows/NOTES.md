# Step 13 notes (verified values)

- Live MCP endpoint: `https://learn-mcp-step-13.stockroom-mcp.workers.dev/mcp`
- Worker: `learn-mcp-step-13` (Cloudflare account `ae3abf8d83ed880d4aaff382914a2768`)
- Deployed version: `5c038daf-f778-48ff-884d-5d276d4130b7` (2026-12-09T09:54:57Z)
- Neon project: `delicate-thunder-06728916` (`learn-mcp-step-07-integration 5`)
- Neon Step 13 branch: `step-13` / `br-orange-unit-befyxsm3` (endpoint `ep-misty-field-bensz7jm`, database `neondb`)
- Hyperdrive: `step-13-hyperdrive` / `fb68e6097398495b861650b840bd46a2` (origin role `step13_connector`, caching disabled)
- Workflow: `learn-mcp-step-13-sales-report` (binding `SALES_REPORT_WORKFLOW`)
- Queues: `learn-mcp-step-13-order-imports` (`d743ccf322d54559a8002491fcfd447f`), DLQ `learn-mcp-step-13-order-imports-dlq` (`34ea8b2b4c32447bba70b5bc8891be8e`)
- D1 (shared auth): `learn-mcp-step-04-auth` / `1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0`
- KV: `SETTINGS_KV` / `089d203d20ff4a73878783efdf270110`

## Existing report

- Report `rep-3ce90bc3-0d7d-4e50-8b82-c6f7255b6aa4` (year 2026) is **published** in Neon.
- Org `XjehjmMeuW2FXCnFO5OT2K9QRRl10hF0`, user/approver `M1DPTMZVZgKIAaKG3qnKHGYyYDS1OHUl`.
- Approved and published at `2026-12-09T09:57:48.854Z`; totals: 15 orders, PKR-equivalent revenue 2679.37, 63 units.
- Cloudflare Workflow instance `rep-3ce90bc3-...` completed successfully (`waitForEvent report-approval` -> `publish` step).

## Migration history (Neon `step-13` branch, `schema_migrations`)

`0001`-`0013` and `0015` are recorded (14 entries). `0014_report_table_permissions.sql` is intentionally **not** recorded: its effects are absent on this branch and it targets the wrong role (`step07_dedicated_connector`). `0015_grant_step13_connector.sql` supersedes it and is recorded after its grants/comments were verified.

## Test results (executed locally)

- `npm test` (Step 13): 17 test files, 231 tests passed.
- `npx tsc --noEmit`: passed.
- Real local PostgreSQL integration harness (Step 12 suite inherited): 20 tests passed.
- Live: `/mcp` returns 401 with RFC 9728 `WWW-Authenticate`; OAuth protected-resource and authorization-server metadata are HTTPS and correct.

## Client verification

- Claude: connector connected; report started, approved and published (workflow evidence above).
- ChatGPT: **not verified** (requires the user to add `https://learn-mcp-step-13.stockroom-mcp.workers.dev/mcp` as a custom connector and complete OAuth in the ChatGPT UI).

## Screenshots

- `claude.png`: pending (user must capture the connected connector + report tools/status in Claude).
- `chatgpt.png`: pending (user must capture the same in ChatGPT after connecting).

## Remaining limitations

- Duplicate-approval idempotency not re-run live (report already published; requires an authenticated MCP call).
- Runtime authority recheck (demote approver before publish) not run live: no dedicated test org with known test-user credentials; the existing report belongs to the real organization.
- Queue/DLQ live E2E not run: no verified disposable test tenant and no approval to send synthetic queue messages into the shared deployed queue.
- Better Auth secret consistency across workers sharing D1 is UNVERIFIED (secrets are write-only; no safe fingerprint mechanism without deploying code).
