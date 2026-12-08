# Step 12 notes: background order imports with Cloudflare Queues

Live `/mcp` URL: https://learn-mcp-step-12.stockroom-mcp.workers.dev/mcp

This folder is a copy of Step 11 plus the Step 12 queue import system. The
official instructions for this step are in this folder's `README.md`, which is
bootcamp-owned; implementation notes live here instead.

The isolated staging design (plan only; nothing provisioned) is the appendix at
the end of this file, after the implementation notes.

## Architecture

```
Claude / ChatGPT
  └─ MCP tool bulk_import_orders (CSV text)
       ├─ parse + validate CSV (pure, bounded)
       ├─ INSERT imports + import_rows in Neon (tenant transaction, RLS)
       └─ send batches of 50 rows to ORDER_IMPORTS queue, return import id

ORDER_IMPORTS queue consumer (same Worker, queue() handler)
  └─ per message: validate envelope → import belongs to company
       → re-check membership and role in D1
       → insert each row through the tenant router (Neon, RLS)
       → record succeeded/failed rows, update counters

learn-mcp-step-12-order-imports-dlq consumer
  └─ mark remaining rows failed, finalize the import

MCP tool get_import_status
  └─ read one import for the signed-in company (small, summarized)
```

Code: `src/imports.ts` (CSV, envelope, producer, consumer core, DLQ, status).

## Worker and resources

| Resource | Value |
| --- | --- |
| Worker | `learn-mcp-step-12` |
| Queue | `learn-mcp-step-12-order-imports` |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` |
| Neon | branch `step-12` (`br-soft-night-befh09i1`), endpoint `ep-old-term-berahab5` |
| D1 | shared auth DB `learn-mcp-step-04-auth` |
| KV | shared `SETTINGS_KV` |
| Durable Object | `UserState` (Step 11 drafts, one class per Worker) |

`wrangler.jsonc` uses the Step 12-only Hyperdrive `a9f5a1b9774448a1bb15adab0c2e2470`
(`step-12-hyperdrive`), which points at the `step-12` branch. It never reuses the
Step 10 or Step 11 Hyperdrive.

## Queue settings (and why)

```jsonc
"queues": {
  "producers": [{ "binding": "ORDER_IMPORTS", "queue": "learn-mcp-step-12-order-imports" }],
  "consumers": [
    {
      "queue": "learn-mcp-step-12-order-imports",
      "max_batch_size": 10,        // 10 messages = up to 500 rows per invocation
      "max_batch_timeout": 30,     // don't wait long when the backlog is small
      "max_retries": 3,            // 4 attempts total, then dead-letter
      "retry_delay": 30,           // let a sleeping Neon compute wake before retrying
      "dead_letter_queue": "learn-mcp-step-12-order-imports-dlq",
      "max_concurrency": 4        // bounded parallel writes; protects Neon and RLS transaction load
    },
    {
      "queue": "learn-mcp-step-12-order-imports-dlq",
      "max_batch_size": 10,
      "max_batch_timeout": 30,
      "max_retries": 3,
      "retry_delay": 60,
      "max_concurrency": 2
    }
  ]
}
```

- **Batch size 10**: each message holds max 50 rows, so one invocation writes at most 500 orders; small enough to stay inside Worker limits and to retry cheaply.
- **Retry delay 30 s**: Neon scales to zero when idle; a first connection can be slow. A short delay avoids burning retries while the compute wakes.
- **Dead-letter queue**: after 3 retries a message moves to the DLQ instead of disappearing (default retention would otherwise drop it).
- **DLQ consumer**: the DLQ is itself consumed, so an import that ran out of retries is marked failed/finalized instead of staying `processing` forever.
- **Max concurrency 4**: several imports can run in parallel without overwhelming the shared Neon branch.
- **DLQ name is configuration**: the queue handler treats `batch.queue` as the DLQ only when it matches `IMPORT_DLQ_QUEUE` (when set) or the Step 12 DLQ name, so an isolated staging Worker with its own queue names still routes dead letters correctly.

## Create the queues (created for Step 12)

```bash
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
```

The Step 12 Neon branch, Hyperdrive, queues and `0009_order_imports.sql` are provisioned, and the Worker is deployed. It needed its own `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and `MCP_RESOURCE_URL` secrets (a new Worker does not inherit another Worker's secrets).

## Database migration

`db/migrations/0009_order_imports.sql` (forward-only):

- `imports(org_id, import_id, user_id, status, total_rows, processed_rows, successful_rows, failed_rows, error_summary, created_at, completed_at)`, PK `(org_id, import_id)`.
- `import_rows(org_id, import_id, row_number, status, order_id, failure_reason, updated_at)`, PK `(org_id, import_id, row_number)`, FK to `imports`.
- RLS **enabled and forced** on both tables with `USING/WITH CHECK (org_id = current_setting('app.tenant_id', true))`.
- `TRUNCATE` revoked from PUBLIC.

Apply with the existing migration runner:

```bash
DATABASE_URL_DIRECT="<step-12 owner url>" npm run migrate
```

## Idempotency design

- Each CSV row gets a deterministic order id: `imp-<importId>-<rowNumber>` (`stableOrderId`).
- The consumer inserts through `createOrder(..., { order_id })`, which returns the existing order when that id already exists, and uses `ON CONFLICT ... DO NOTHING` for the order and its items.
- Row progress is updated with `UPDATE ... WHERE status <> 'succeeded'`, so counters never double-count.
- A repeated delivery therefore changes nothing in the database. `test/step12-imports.spec.ts` delivers the same message twice and asserts one order per row.

## Retry and dead-letter behavior

- Transient errors (`ECONNRESET`, timeouts, deadlocks, connection errors) are rethrown so the queue retries the whole message. Rows already committed are idempotent on retry.
- Permanent errors (invalid customer/product, constraint violations, etc.) mark just that row failed and continue with the other rows.
- Authorization loss (user removed, role no longer allowed) refuses the import: remaining rows become `refused` and the import finishes as `refused`.
- Exhausted messages land in the DLQ, whose consumer marks their rows failed and finalizes the import.

## Local development

```bash
npm install                 # postinstall patches deps
npm run build:widgets
npm run dev                 # wrangler dev, local Queues emulated
npm test                    # vitest (Workers runtime)
npm run typecheck
npm run deploy -- --dry-run
```

Queue delivery is emulated locally by the Workers runtime in Wrangler and
Vitest, so no remote queue is needed for tests.

## Testing

- `npm test` runs all specs, including `test/step12-imports.spec.ts` (CSV, limits, batching, envelope, idempotent duplicate delivery, transient vs permanent errors, refusal, DLQ, partial enqueue) and `test/step12-queue-handler.spec.ts` (the real `queue()` handler in the Workers runtime).
- **Real local PostgreSQL** (`tests/integration/local-postgres.integration.spec.ts`) runs against the WSL PostgreSQL instance and creates disposable databases; it skips unless `LOCAL_PG_URL` points at localhost. The RLS block additionally needs `LOCAL_PG_CONNECTOR_URL` for a `NOBYPASSRLS` login whose role is literally named `step12_connector` (the harness grants to that name), and the local server needs the `vector` extension available (install it once in `template1` as the postgres superuser). `LOCAL_PG_URL` must be a login that bypasses RLS locally (this harness runs raw assertions as the table owner), while the RLS block deliberately uses the separate `NOBYPASSRLS` connector. No Neon or other remote database is ever contacted by this harness.
- A live end-to-end queue import needs an authenticated MCP client (Claude/ChatGPT or a disposable OAuth account) because queue messages can only be produced by the Worker under a verified tenant. A vitest attempt to drive the real queue handler against the Step 12 Neon branch hit a `pg-cloudflare` "socket has been closed" error under the local Hyperdrive emulation; run real Worker-runtime DB integration in `wrangler dev`/deployed instead.

## Sample CSV

`sample-orders.csv` mixes good rows with deliberately bad ones: quantity 0,
impossible date `2026-02-30`, unsupported status `pending`, a short row, a
duplicate order number, a missing customer, an unknown product, and an empty
date field.

## Testing prompts for Claude and ChatGPT

- "Import this CSV with bulk_import_orders and then follow it with get_import_status until it finishes: `<paste sample-orders.csv>`"
- "Which rows of import `<id>` failed and why?"
- "Give me a monthly sales review for my company using get_sales_summary and list_orders."

## Inspecting queues in the Cloudflare dashboard

Cloudflare dashboard → **Workers & Pages → Queues → learn-mcp-step-12-order-imports**
shows backlog, messages sent/retried, consumer errors and the metrics graph.
Open **learn-mcp-step-12-order-imports-dlq** to see dead-lettered messages, and
use its message viewer to inspect a body (never paste customer data elsewhere).

## Future: file uploads instead of CSV text

Today the CSV travels as text inside the tool call, so it passes through the
model's context and must stay under 256 KiB. MCP's File Uploads extension
(experimental draft) would let the server return a pre-signed upload target; for
this project that would be a pre-signed upload to Cloudflare R2 under an
`org:<orgId>:` key, with `bulk_import_orders` accepting a file reference instead
of CSV text. The Worker would then stream the object, validate it and enqueue
batches exactly as now, so the queue/consumer design stays unchanged.

## Known limitations

- `find_products` needs product embeddings; the copied `scripts/embed-demo-products.mjs` backfills them (set `SEED_BRANCH` explicitly; it refuses to guess a branch).
- The copied seed scripts also require an explicit `SEED_BRANCH` so they never write to another step's branch.

## Staging-only failure injection (test hooks)

`src/test-hooks.ts` is **off by default**. It can only fire when all of these are set:
`IMPORT_TEST_MODE="1"`, `IMPORT_TEST_ORG_ID` equals the verified tenant,
the import id starts with `IMPORT_TEST_IMPORT_PREFIX` (default `imp-test-`), and the
specific flag is on (`IMPORT_TEST_TRANSIENT`, `IMPORT_TEST_FAIL_AFTER_ORDER`,
`IMPORT_TEST_FAIL_ENQUEUE_AFTER_BATCH`). It never skips auth, tenant or RLS checks;
it only makes the operation fail. Production must never set these variables.
The gate logic and the recovery paths (transient retry, order-persisted-then-row-update
failure followed by redelivery) are unit-tested.

The producer mints `imp-<uuid>` ids normally, and only a staging window with
`IMPORT_TEST_MODE=1` mints `imp-test-…` ids, so a real import can never match the
injection prefix. See the staging appendix (A0, A12).

## Appendix — Isolated staging environment (plan only)

Status: **PLAN ONLY for provisioning. Nothing in this appendix has been
executed.** No resources were created, no migrations applied, no secrets
changed, no deploys, no queue messages. The two A0 code changes are the only
part already implemented, and only in the local working tree. It designs a fully isolated staging environment for Step 12 without
changing `wrangler.jsonc` or any existing Worker, Queue, Hyperdrive, D1, KV or
Neon branch.

AGENTS.md keeps step-level learner notes in this `NOTES.md` and bootcamp guides
in `docs/`, so the staging plan lives here rather than in a separate root file.

### A0. Code prerequisites (implemented)

Both changes below are **implemented in `src/` and covered by unit tests**. They
change nothing for production, and the staging Worker needs them to exercise the
DLQ and fault-injection paths.

1. **DLQ routing is configuration.** `resolveDlqName` (`src/imports.ts`) returns
   `IMPORT_DLQ_QUEUE` when the Worker sets it, and otherwise the Step 12 constant
   `IMPORT_DLQ_NAME`. The queue handler uses it, so the staging DLQ
   `learn-mcp-step-12-staging-imports-dlq` is handled by `processDlqMessage`
   (rows marked failed) instead of by `processImportMessage` (rows retried, and
   possibly re-succeeded). Production sets no var and behaves exactly as before.
   The staging config therefore sets
   `"IMPORT_DLQ_QUEUE": "learn-mcp-step-12-staging-imports-dlq"` (A4), and the
   guard (A8) requires it to match `dead_letter_queue`.

2. **Test imports get a prefixed id.** `buildImportId` (`src/imports.ts`) mints
   `imp-<uuid>` normally and `<IMPORT_TEST_IMPORT_PREFIX><uuid>` only while
   `IMPORT_TEST_MODE=1`, so `shouldInject` (`src/test-hooks.ts`) can fire for an
   import an operator created during that window and for nothing else. An
   unusable prefix (empty, over 32 characters, or containing anything other than
   letters, digits and hyphens) falls back to `imp-`, so an id can never become
   invalid.

3. **Environment identity is configuration.** `get_environment_info` reads
   `WORKER_NAME` and `HYPERDRIVE_ID` from the Worker's vars, falling back to the
   Step 12 values. Staging sets both in `wrangler.staging.jsonc`, so the tool
   describes the Worker it is actually running in instead of reporting
   production identifiers. Neither value is a secret or a connection string.

The staging config now exists as `wrangler.staging.jsonc` with `<STAGING_...>`
placeholders. Run `scripts/check-staging-config.ps1` before anything else: it
exits non-zero while a placeholder remains. A dry run alone does **not** catch
placeholders (it prints the bindings and exits 0), so the guard is the gate.

Tests: `test/step12-imports.spec.ts`, in the "Step 12 DLQ routing name" and
"Step 12 test-mode import ids" blocks, covers the fallback, the override and the
prefix guard. `test/stateless.spec.ts` keeps asserting the production defaults
that apply when no override vars are bound.

### A1. Current inventory (read-only)

#### Cloudflare account

Account: `Ilsafatima799@gmail.com's Account`
Account ID: `ae3abf8d83ed880d4aaff382914a2768`
workers.dev subdomain (from existing URLs): `stockroom-mcp`

#### Existing Step 12 resources

| Resource | Binding | Name / ID | Origin or note |
| --- | --- | --- | --- |
| Worker | - | `learn-mcp-step-12` | tag `190acf0db16449408ad2ecf8619f5e03`; handlers `fetch`,`queue`; DO `UserState` |
| Queue | `ORDER_IMPORTS` | `learn-mcp-step-12-order-imports` / `15ace2575ded481d806770de682450ba` | producer+consumer `learn-mcp-step-12` |
| DLQ | - | `learn-mcp-step-12-order-imports-dlq` / `9d9fd8419a5d4210802381856f572327` | consumer `learn-mcp-step-12` |
| Hyperdrive | `HYPERDRIVE` | `step-12-hyperdrive` / `a9f5a1b9774448a1bb15adab0c2e2470` | `ep-old-term-berahab5.c-9.us-east-2.aws.neon.tech` / `neondb` / `step12_connector`; caching disabled |
| Hyperdrive (dedicated tenant) | `TENANT_DB_DEDICATED_A` | `step-07-integration-dedicated` / `2255517fd3b1476c9b8de63662fb64f9` | shared test dedicated-tenant binding; not Step-12-owned |
| D1 | `DB` | `learn-mcp-step-04-auth` / `1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0` | shared auth DB across steps |
| KV | `SETTINGS_KV` | `f02f514c798f4039a80db9dad75af38e` | shared settings cache |
| Secrets on Worker | - | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `MCP_RESOURCE_URL` | names only; values never read |

#### Neon

Project: `learn-mcp-step-07-integration 5` / `delicate-thunder-06728916` (AWS us-east-2, PG18, org `org-noisy-grass-71620556`)
Step 12 branch: `step-12` / `br-soft-night-befh09i1` (parent `step-11` / `br-jolly-cherry-be50pulg`)
Step 12 endpoint: `ep-old-term-berahab5` (read_write, idle)
Production branch (exists in same project): `production` / `br-dawn-frost-beaawj6j` (default, primary)
Branch limit: free_v3, `branches_limit: 10`; **9 branches currently exist**, so only **one** branch can be added.

### A1a. Staging resources actually created (verified)

Created on 2026-12-07 from this machine; verified with `wrangler queues list`,
`wrangler d1 list` and `wrangler kv namespace list`. Phase B's queue, D1 and KV
commands have been run: do not create them again.

| Resource | Name | Verified id / state |
| --- | --- | --- |
| Queue | `learn-mcp-step-12-staging-imports` | `b414eb27af6e43c894106942c2951863` (no producer/consumer until deploy) |
| DLQ | `learn-mcp-step-12-staging-imports-dlq` | `5756a6b5f95e4a22ae8bf368e606a87a` (no consumer until deploy) |
| D1 | `learn-mcp-step-12-staging-auth` | `be14666a-9346-4ee9-9172-b4bba3e0ff36`; migrations `0001`–`0003` applied with `--remote` |
| KV | `learn-mcp-step-12-staging-kv` | `fe5662cba37b453b8cc92e9ca11d3c77` |
| Neon branch | `step-12-staging` | **not created yet** (needs Neon credentials) |
| Hyperdrive | `step-12-staging-hyperdrive` | **not created yet** (needs the staging database URL) |
| Worker | `learn-mcp-step-12-staging` | **not deployed** |

With those ids in `wrangler.staging.jsonc`, the guard now fails on exactly one
item: `<STAGING_HYPERDRIVE_ID>`. Nothing production was touched.

### A2. Proposed staging resources

| Resource | Proposed name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-12-staging` | separate script in the same account |
| Queue | `learn-mcp-step-12-staging-imports` | producer + consumer for staging worker |
| DLQ | `learn-mcp-step-12-staging-imports-dlq` | dead-letter target for staging queue only |
| Neon branch | `step-12-staging` | parent `step-12` (`br-soft-night-befh09i1`) |
| Hyperdrive | `step-12-staging-hyperdrive` | origin = staging Neon endpoint only |
| D1 | `learn-mcp-step-12-staging-auth` | dedicated auth DB |
| KV | `learn-mcp-step-12-staging-kv` | dedicated settings cache |

Public staging URL (expected; confirm the account subdomain before provisioning):
`https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev`

### A3. Isolation model

| Dependency | Staging binding | Cannot reach existing env because |
| --- | --- | --- |
| Neon business DB | `HYPERDRIVE` → `step-12-staging-hyperdrive` → `step-12-staging` endpoint | distinct Hyperdrive ID and connection string; origin host verified against the staging endpoint |
| Dedicated tenant DB | **not bound** | staging config omits `TENANT_DB_DEDICATED_A`; `TENANT_DB_BINDINGS="HYPERDRIVE"` |
| Auth DB | `DB` → staging D1 | distinct D1 database ID |
| Settings cache | `SETTINGS_KV` → staging KV | distinct KV namespace ID |
| Import queue | `ORDER_IMPORTS` → `learn-mcp-step-12-staging-imports` | distinct queue name/ID; no reference to `learn-mcp-step-12-order-imports` |
| DLQ | `learn-mcp-step-12-staging-imports-dlq` | distinct queue name/ID; see A0 change 1 |
| Durable Object | `USER_STATE` | DO namespaces are per-script; staging worker has its own |
| Workers AI | `AI` | stateless account-level inference binding; no tenant state |

The staging Worker must **never** be given the production Hyperdrive ID
`a9f5a1b9774448a1bb15adab0c2e2470`, the existing queue names, the existing D1 ID
`1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0` or the existing KV ID `f02f514c798f4039a80db9dad75af38e`.

### A4. Proposed `wrangler.staging.jsonc` (new file; existing `wrangler.jsonc` untouched)

Placeholders are filled only after approved provisioning. Do not deploy with
placeholders.

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "learn-mcp-step-12-staging",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-07",
  "compatibility_flags": ["nodejs_compat"],
  "ai": { "binding": "AI" },
  "durable_objects": {
    "bindings": [{ "name": "USER_STATE", "class_name": "UserState" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["UserState"] }],
  "triggers": { "crons": ["*/10 * * * *"] },
  "queues": {
    "producers": [
      { "binding": "ORDER_IMPORTS", "queue": "learn-mcp-step-12-staging-imports" }
    ],
    "consumers": [
      {
        "queue": "learn-mcp-step-12-staging-imports",
        "max_batch_size": 10,
        "max_batch_timeout": 30,
        "max_retries": 3,
        "retry_delay": 30,
        "dead_letter_queue": "learn-mcp-step-12-staging-imports-dlq",
        "max_concurrency": 4
      },
      {
        "queue": "learn-mcp-step-12-staging-imports-dlq",
        "max_batch_size": 10,
        "max_batch_timeout": 30,
        "max_retries": 3,
        "retry_delay": 60,
        "max_concurrency": 2
      }
    ]
  },
  "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<STAGING_HYPERDRIVE_ID>" }],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "learn-mcp-step-12-staging-auth",
      "database_id": "<STAGING_D1_ID>",
      "migrations_dir": "migrations"
    }
  ],
  "kv_namespaces": [{ "binding": "SETTINGS_KV", "id": "<STAGING_KV_ID>" }],
  "vars": {
    "TENANT_DB_BINDINGS": "HYPERDRIVE",
    "WORKER_NAME": "learn-mcp-step-12-staging",
    "HYPERDRIVE_ID": "<STAGING_HYPERDRIVE_ID>",
    "IMPORT_DLQ_QUEUE": "learn-mcp-step-12-staging-imports-dlq",
    "IMPORT_TEST_MODE": "0"
  }
}
```

Notes:

- `dead_letter_queue` must be exactly `learn-mcp-step-12-staging-imports-dlq`,
  and the second consumer must consume that same name; the guard in A8 checks both.
- `IMPORT_DLQ_QUEUE` is what the Worker's queue handler compares `batch.queue`
  against (A0). It must name the same queue as `dead_letter_queue`.
- `IMPORT_TEST_MODE` defaults to `0`. Turn it on only during a controlled
  staging fault-injection window, and only with `IMPORT_TEST_ORG_ID` set to a
  staging test org (A12).
- The staging cron runs every 10 minutes like production. It only touches
  staging D1/Neon. If you want no background activity before the E2E run,
  temporarily remove `triggers` from the staging config (requires a redeploy).
- `TENANT_DB_BINDINGS="HYPERDRIVE"` means even a `dedicated` row in staging D1's
  `tenants` table cannot route to another Hyperdrive binding unless one is
  explicitly added to the staging config.

### A5. Neon branch design

**Recommended parent: `step-12` (`br-soft-night-befh09i1`)**, creating
`step-12-staging`.

Why:

- It mirrors the current Step 12 schema/data, so staging exercises the exact
  upgrade path for `0012` (the only Step 12 migration not yet applied remotely).
- Full fresh-chain replay (`0009`→`0012` from `step-11`) is already covered by the
  local real-PostgreSQL integration tests, and the free plan has only **one**
  branch slot left.
- Using `production` (`br-dawn-frost-beaawj6j`) as parent is **forbidden** for staging.

Branch-slot constraint: 9 of 10 branches are used. Creating `step-12-staging`
uses the last slot. A second staging branch (for fresh replay) is not possible
without deleting a branch or raising the limit. There is an unnamed leftover
branch `br-delicate-morning-be9ni9ax`; deleting it is destructive, requires
explicit approval, and is not recommended just to free a slot.

#### Data consideration

A Neon branch is copy-on-write with the parent's data at creation time.
`step-12` is a bootcamp/demo branch, but confirm it holds no real customer data
before copying. Branch creation itself must be approved.

#### Staging-only credentials, and the inherited role

Create a new role on the staging branch, e.g. `step12_staging_connector`, with
`NOBYPASSRLS` and its own password. Never reuse `step12_connector` or its
password.

Branching copies role definitions from the parent, so the staging branch also
carries `step12_connector` **with the production connector's password**. Verify
and close that path on the staging branch only:

```bash
# as the staging branch owner
psql "$STAGING_OWNER_URL" -c "\du"
# Confirm which roles were inherited, then disable the production connector on staging:
psql "$STAGING_OWNER_URL" -c "ALTER ROLE step12_connector NOLOGIN;"
```

If `step12_connector` is not present on the branch, skip the `ALTER ROLE`. Do not
run this against the `step-12` branch or production.

### A6. Migration strategy

Because `0009`–`0012` are idempotent (`CREATE TABLE IF NOT EXISTS`,
`DROP POLICY IF EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`
+ `ADD CONSTRAINT`), the full Step 12 chain can be replayed on the staging branch
as an idempotency test:

1. Run as the staging branch owner (DDL), never as the connector:
   `0009_order_imports.sql` → `0010_import_recovery.sql` →
   `0011_import_counter_constraints.sql` → `0012_import_batch_payload.sql`.
2. `0011` performs a data check and raises an exception if existing rows violate
   counter invariants. If it fails, stop and inspect; do not bypass.
3. After DDL, grant DML to `step12_staging_connector`:
   `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports, import_rows, import_batches TO step12_staging_connector;`
   (never `BYPASSRLS`, never `TRUNCATE`).
4. Verify with `information_schema.columns` (`rows_json`), `pg_constraint`,
   `pg_policies`.

Rollback of a migration: the preferred rollback is deleting the disposable
staging branch, not reverse SQL. `0012` alone could be reversed with
`ALTER TABLE import_batches DROP COLUMN IF EXISTS rows_json;` but the current
Worker code requires it, so only together with a Worker rollback.

### A7. Better Auth staging design

- `BETTER_AUTH_URL` = `https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev`
  (exact origin, no trailing slash).
- `MCP_RESOURCE_URL` = `https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev/mcp`.
- `BETTER_AUTH_SECRET` = a **new** random staging-only value.
  Because staging D1 is dedicated, it does **not** need to match other workers;
  the in-code warning about matching secrets (`src/auth.ts`) applies only to a
  shared D1.
- Auth endpoints on staging: `/api/auth/*`; authorization-server metadata
  `/api/auth/.well-known/oauth-authorization-server`; protected-resource metadata
  `/.well-known/oauth-protected-resource/mcp`.
- Staging D1 starts empty, so there are no production users, sessions, OAuth
  clients or JWKS keys. Claude/ChatGPT register fresh clients against staging
  redirect URIs only.
- Create staging-only test users/orgs in staging D1. Never copy production org IDs.
- Secrets are set with `wrangler secret put` (approval required) and never printed.

### A8. Queue and DLQ isolation (and the configuration guard)

- Staging uses only `learn-mcp-step-12-staging-imports` and
  `learn-mcp-step-12-staging-imports-dlq`.
- The staging config has no reference to the existing queues.
- Retry/DLQ behaviour is configured identically to production so staging
  exercises the same code paths (3 retries then DLQ; the DLQ consumer retries 3
  times).

The same checks are committed as a runnable guard, which is what you should
actually run before every staging deploy:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-staging-config.ps1
# exit 0 + "staging isolation guard: OK" = safe; any other output = stop
```

The reference implementation below is the same logic, kept here so the checks are
reviewable in one place. It makes positive assertions about the staging config
(not only a forbidden-string search), so a copy-pasted or half-edited config
fails loudly instead of pointing at production.

```powershell
cd D:\mcp-hackathon\learn-mcp\step-12-queues
$raw = Get-Content .\wrangler.staging.jsonc -Raw
$cfg = $raw | ConvertFrom-Json

# 1. Worker name is exact (catches a copy of the production config)
if ($cfg.name -ne 'learn-mcp-step-12-staging') { throw "worker name is '$($cfg.name)', expected 'learn-mcp-step-12-staging'" }

# 2. Exactly one Hyperdrive entry, bound as HYPERDRIVE, with a well-formed id
if (@($cfg.hyperdrive).Count -ne 1) { throw "expected exactly 1 hyperdrive entry, found $(@($cfg.hyperdrive).Count)" }
if ($cfg.hyperdrive[0].binding -ne 'HYPERDRIVE') { throw "hyperdrive binding is '$($cfg.hyperdrive[0].binding)'" }
if ($cfg.hyperdrive[0].id -notmatch '^[0-9a-f]{32}$') { throw 'hyperdrive id is not a 32-character hex id (transposed or truncated?)' }

# 3. No dedicated-tenant binding at all
if ($raw -match 'TENANT_DB_DEDICATED_A') { throw 'staging config must not reference TENANT_DB_DEDICATED_A' }
if ($cfg.vars.TENANT_DB_BINDINGS -ne 'HYPERDRIVE') { throw "TENANT_DB_BINDINGS is '$($cfg.vars.TENANT_DB_BINDINGS)', expected HYPERDRIVE" }

# 4. Both staging queues present, wired to the corrected DLQ name
$producer = @($cfg.queues.producers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports' })
if ($producer.Count -ne 1 -or $producer[0].binding -ne 'ORDER_IMPORTS') { throw 'producer must bind ORDER_IMPORTS to learn-mcp-step-12-staging-imports' }
$consumer = @($cfg.queues.consumers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports' })
if ($consumer.Count -ne 1) { throw 'missing consumer for learn-mcp-step-12-staging-imports' }
if ($consumer[0].dead_letter_queue -ne 'learn-mcp-step-12-staging-imports-dlq') { throw "dead_letter_queue is '$($consumer[0].dead_letter_queue)', expected 'learn-mcp-step-12-staging-imports-dlq'" }
$dlqConsumer = @($cfg.queues.consumers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports-dlq' })
if ($dlqConsumer.Count -ne 1) { throw 'missing consumer for learn-mcp-step-12-staging-imports-dlq' }
foreach ($q in @('learn-mcp-step-12-order-imports','learn-mcp-step-12-order-imports-dlq')) {
  if ($raw -match [regex]::Escape($q)) { throw "staging config references production queue $q" }
}

# 5. Resource ids have the right shape and are not any production id
$forbiddenIds = @(
  'a9f5a1b9774448a1bb15adab0c2e2470',      # step-12-hyperdrive
  '2255517fd3b1476c9b8de63662fb64f9',      # TENANT_DB_DEDICATED_A
  '1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0',  # shared D1
  'f02f514c798f4039a80db9dad75af38e'       # shared KV
)
foreach ($id in $forbiddenIds) {
  if ($raw -match [regex]::Escape($id)) { throw "staging config references production id $id" }
}
if (@($cfg.d1_databases).Count -ne 1) { throw 'expected exactly 1 D1 database' }
if ($cfg.d1_databases[0].database_id -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') { throw 'D1 database_id is not a UUID (transposed or truncated?)' }
if (@($cfg.kv_namespaces).Count -ne 1) { throw 'expected exactly 1 KV namespace' }
if ($cfg.kv_namespaces[0].id -notmatch '^[0-9a-f]{32}$') { throw 'KV id is not a 32-character hex id (transposed or truncated?)' }

# 6. No placeholders survive, and the DLQ-name var matches the queue it names
if ($raw -match '<STAGING_') { throw 'placeholders remain in wrangler.staging.jsonc' }
if ($cfg.vars.IMPORT_DLQ_QUEUE -ne 'learn-mcp-step-12-staging-imports-dlq') { throw "IMPORT_DLQ_QUEUE is '$($cfg.vars.IMPORT_DLQ_QUEUE)', expected 'learn-mcp-step-12-staging-imports-dlq'" }

# 7. Environment identity vars match the bindings (get_environment_info reads them)
if ($cfg.vars.WORKER_NAME -ne 'learn-mcp-step-12-staging') { throw "WORKER_NAME is '$($cfg.vars.WORKER_NAME)'" }
if ($cfg.vars.HYPERDRIVE_ID -ne $cfg.hyperdrive[0].id) { throw 'HYPERDRIVE_ID var must equal the HYPERDRIVE binding id' }

'staging isolation guard: OK'
```

`IMPORT_DLQ_QUEUE` is read by the Worker's queue handler (A0). The guard makes
sure the var and the `dead_letter_queue` entry can never drift apart.

### A9. Hyperdrive isolation

- Create a new Hyperdrive config `step-12-staging-hyperdrive` whose origin is the
  **staging branch endpoint host** and the staging connector role.
- Keep caching **disabled** (same as Step 12).

`wrangler hyperdrive list` does not show the origin host, so verify with the
get operation, which prints the config:

```powershell
cd D:\mcp-hackathon\learn-mcp\step-12-queues
$cfg = Get-Content .\wrangler.staging.jsonc -Raw | ConvertFrom-Json
npx wrangler hyperdrive get $cfg.hyperdrive[0].id
# Read the printed origin host and confirm:
#   equals <STAGING_ENDPOINT_HOST>
#   is NOT ep-old-term-berahab5.c-9.us-east-2.aws.neon.tech  (step-12)
#   is NOT ep-wild-feather-be6rk2ed.c-9.us-east-2.aws.neon.tech (production)
# If your Wrangler version supports --json, this comparison can be scripted.
```

The connection string contains a password: pass it via a local ignored
value/prompt, never commit it, never paste it into logs.

### A10. D1 and KV isolation, and how D1 migrations relate to `ensureSchema()`

- D1 `learn-mcp-step-12-staging-auth` is a new database.
- KV `learn-mcp-step-12-staging-kv` is a new namespace.
- Verify IDs differ from the existing IDs before deploy (guard in A8 plus
  `wrangler d1 list` / `wrangler kv namespace list`).
- Do not point staging at the shared D1/KV: staging tests and watchdog state
  must not mutate bootcamp/production auth or cache data.

#### `wrangler d1 migrations apply --remote` versus `ensureSchema()`

The Worker creates its own auth/tenant schema on first use: `ensureSchema()`
(`src/index.ts:37`) is memoised per isolate, checks `sqlite_master` for the
`user` table, runs the bundled `AUTH_SCHEMA_SQL` when it is missing, and then
calls `ensureTenantSchema()`. So a brand-new staging D1 would work without any
manual step.

The explicit migration is still part of the plan, as **belt and braces, not a
duplicate**:

| | `wrangler d1 migrations apply --remote` | `ensureSchema()` in the Worker |
| --- | --- | --- |
| Runs | once, from your machine, before traffic | on the first request in each isolate |
| Records | rows in `d1_migrations` (audit, re-runnable, ordered) | nothing |
| Verifiable | yes: inspect the DB before any client connects | only after a request |
| Purpose | deterministic, auditable schema rollout | keeps a fresh Worker working |

They are complementary and both idempotent (`CREATE TABLE IF NOT EXISTS`), so
running the migration first does not conflict with `ensureSchema()`; the Worker
simply finds the tables already present. Keep the migration step: it makes the
staging database inspectable and auditable before the first request, and it is
what `migrations_dir` exists for. Nothing in this plan removes it.

```powershell
npx wrangler d1 migrations apply learn-mcp-step-12-staging-auth --remote -c .\wrangler.staging.jsonc
```

### A11. Exact provisioning commands

#### Platform note (important)

This repository's `node_modules` contains **Windows** binaries
(`@esbuild/win32-x64`, `workerd-windows-64`). WSL has Node, but Wrangler
bundling/deploy from WSL against this `node_modules` is unreliable. Therefore:

- **Wrangler commands (resource creation, deploy, secrets): run in Windows
  PowerShell** in `D:\mcp-hackathon\learn-mcp\step-12-queues`.
- **PostgreSQL/psql commands: run in WSL**, using
  `/mnt/d/mcp-hackathon/learn-mcp/step-12-queues`.

Do not run `npm install` in WSL on the shared folder: it would replace the
Windows `node_modules` with Linux binaries and break the existing Windows setup.

#### Phase A: Neon branch and role (WSL + Neon access; APPROVAL REQUIRED)

1. Create the branch (Neon console, or Neon MCP `create_branch` with:
   `project_id=delicate-thunder-06728916`, `parent_branch_id=br-soft-night-befh09i1`,
   `name=step-12-staging`).
2. Read its endpoint host (Neon console or `list_postgres_endpoints`; expect a
   new `ep-...` host).
3. Disable the inherited production connector on the staging branch (A5).
4. In WSL, create the staging role and apply the migrations:

```bash
cd /mnt/d/mcp-hackathon/learn-mcp/step-12-queues
read -rsp "staging owner connection URL: " STAGING_OWNER_URL; echo
read -rsp "new staging connector password: " STAGING_CONN_PW; echo
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -c "CREATE ROLE step12_staging_connector LOGIN PASSWORD '$STAGING_CONN_PW' NOBYPASSRLS;"
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -f db/migrations/0009_order_imports.sql
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -f db/migrations/0010_import_recovery.sql
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -f db/migrations/0011_import_counter_constraints.sql
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -f db/migrations/0012_import_batch_payload.sql
psql "$STAGING_OWNER_URL" -v ON_ERROR_STOP=1 -c "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports, import_rows, import_batches TO step12_staging_connector;"
unset STAGING_OWNER_URL STAGING_CONN_PW
```

Expected: 0009/0010 notice existing objects; 0011 succeeds only if counter data
is valid; 0012 adds `rows_json`.

#### Phase B: Cloudflare resources (Windows PowerShell; APPROVAL REQUIRED)

```powershell
cd D:\mcp-hackathon\learn-mcp\step-12-queues

# Queues
npx wrangler queues create learn-mcp-step-12-staging-imports
npx wrangler queues create learn-mcp-step-12-staging-imports-dlq

# D1
npx wrangler d1 create learn-mcp-step-12-staging-auth
# copy database_id into wrangler.staging.jsonc

# KV
npx wrangler kv namespace create learn-mcp-step-12-staging-kv
# copy id into wrangler.staging.jsonc

# Hyperdrive (password via prompt/local ignored value; never echo)
npx wrangler hyperdrive create step-12-staging-hyperdrive --connection-string="postgresql://step12_staging_connector:<PW>@<STAGING_ENDPOINT_HOST>:5432/neondb?sslmode=require" --caching-disabled
# confirm flags with: npx wrangler hyperdrive create --help
# copy id into wrangler.staging.jsonc

# Auth schema in staging D1 (belt and braces; see A10)
npx wrangler d1 migrations apply learn-mcp-step-12-staging-auth --remote -c .\wrangler.staging.jsonc
```

#### Phase C: Worker secrets and deploy (APPROVAL REQUIRED)

Generate the staging secret in either shell — both give 32 cryptographically
random bytes as hex:

Git Bash:

```bash
openssl rand -hex 32
```

Windows PowerShell (no OpenSSL needed):

```powershell
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
```

Then set the secrets and deploy:

```powershell
cd D:\mcp-hackathon\learn-mcp\step-12-queues
npx wrangler secret put BETTER_AUTH_SECRET --name learn-mcp-step-12-staging -c .\wrangler.staging.jsonc
npx wrangler secret put BETTER_AUTH_URL    --name learn-mcp-step-12-staging -c .\wrangler.staging.jsonc
npx wrangler secret put MCP_RESOURCE_URL   --name learn-mcp-step-12-staging -c .\wrangler.staging.jsonc

npx wrangler deploy -c .\wrangler.staging.jsonc
```

Values:

- `BETTER_AUTH_SECRET`: the fresh random value from above.
- `BETTER_AUTH_URL`: `https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev`
- `MCP_RESOURCE_URL`: `https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev/mcp`

Expected: Worker `learn-mcp-step-12-staging` created, queue consumers attached
to the staging queues, cron registered.

#### Phase D: Staging seed data (APPROVAL REQUIRED; staging only)

- Create test users and two orgs (`org-staging-a`, `org-staging-b`) via the
  staging sign-in page or Better Auth API.
- Optionally insert `tenants` rows for those orgs (shared tier,
  `database_binding = NULL`).
- Never copy production/bootcamp org IDs or D1 rows.

### A12. Verification commands and expected results

```powershell
# 1. Isolation guard (A8) -> "staging isolation guard: OK"
# 2. Config dry run (no deploy):
npx wrangler deploy --dry-run -c .\wrangler.staging.jsonc
# Expected bindings: ORDER_IMPORTS -> learn-mcp-step-12-staging-imports,
# HYPERDRIVE -> <staging id>, DB -> staging D1, SETTINGS_KV -> staging KV,
# NO TENANT_DB_DEDICATED_A, name learn-mcp-step-12-staging.

# 3. Queues
npx wrangler queues list
# Expected: staging queue + staging DLQ exist; after deploy both consumers =
# learn-mcp-step-12-staging; the existing learn-mcp-step-12 queues are untouched.

# 4. Hyperdrive (origin host is only visible from get, not list)
$cfg = Get-Content .\wrangler.staging.jsonc -Raw | ConvertFrom-Json
npx wrangler hyperdrive get $cfg.hyperdrive[0].id

# 5. D1 / KV
npx wrangler d1 list
npx wrangler kv namespace list
# Expected: staging D1/KV IDs differ from the existing shared ones.

# 6. Secret names only (never values)
npx wrangler secret list --name learn-mcp-step-12-staging
# Expected: BETTER_AUTH_SECRET, BETTER_AUTH_URL, MCP_RESOURCE_URL.
```

#### Type generation limitation

`npm run typecheck` is `wrangler types && tsc`, and `wrangler types` reads the
**default** `wrangler.jsonc`; it does not pick up `wrangler.staging.jsonc`
automatically. The committed `worker-configuration.d.ts` therefore describes the
production bindings, and **a typo in the staging config will not be caught by
`tsc`**.

- Do not regenerate and commit `worker-configuration.d.ts` from the staging
  config; it would change the types of the production Worker.
- If you want staging types for a one-off check, write them to a temp path
  (`npx wrangler types -c .\wrangler.staging.jsonc --path $env:TEMP\staging-env.d.ts`)
  and delete the file; confirm the flag with `npx wrangler types --help` for
  your Wrangler version.
- The real pre-deploy binding validation is the **dry run** above (plus the A8
  guard), not the typechecker.

#### PostgreSQL checks (WSL, with the staging connector URL)

```bash
cd /mnt/d/mcp-hackathon/learn-mcp/step-12-queues
read -rsp "staging connector URL: " STAGING_CONN_URL; echo
psql "$STAGING_CONN_URL" -c "SELECT current_database(), inet_server_addr(), version();"
psql "$STAGING_CONN_URL" -c "SELECT column_name FROM information_schema.columns WHERE table_name='import_batches' AND column_name='rows_json';"
psql "$STAGING_CONN_URL" -c "SELECT conname FROM pg_constraint WHERE conrelid='imports'::regclass AND conname LIKE 'imports_%' ORDER BY 1;"
psql "$STAGING_CONN_URL" -c "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('imports','import_rows','import_batches');"
# RLS: tenant A sees only A; tenant B only B; empty tenant sees nothing
psql "$STAGING_CONN_URL" -c "BEGIN; SELECT set_config('app.tenant_id','org-staging-a',true); SELECT count(*) FROM imports; ROLLBACK;"
unset STAGING_CONN_URL
```

Expected: `rows_json` present; counter constraints present; RLS enabled and
forced on all three tables; cross-tenant counts 0.

#### Queue E2E (APPROVAL REQUIRED; staging worker + test org only)

1. Connect Claude to `https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev/mcp`
   and complete staging OAuth.
2. `npx wrangler tail learn-mcp-step-12-staging` (read-only live logs; approval).
3. Call `bulk_import_orders` with a 2–3 row CSV for `org-staging-a`; poll
   `get_import_status`.
4. Expected: batch consumed, rows succeeded (or row-level failures with
   reasons), counters `processed = successful + failed ≤ total`, import terminal.
5. Recovery: call `recover_import` for a stale import; expected no duplicate
   orders, `requeued`/`finalized` result.
6. DLQ/retry: enable test mode on **staging only** with the dedicated prefix:
   `IMPORT_TEST_MODE=1`, `IMPORT_TEST_ORG_ID=org-staging-a`,
   `IMPORT_TEST_IMPORT_PREFIX=imp-test-`, `IMPORT_TEST_TRANSIENT=1`.
   Only imports whose id starts with `imp-test-` can be injected; real imports
   are `imp-<uuid>`, so they are never eligible. Test mode makes the producer
   mint `imp-test-` ids (A0), so create the throwaway import while it is on and
   turn it off immediately afterwards. Trigger one such import, observe retries
   then dead-lettering, and confirm the DLQ consumer (A0) marks the rows failed
   rather than re-processing them. Then set `IMPORT_TEST_MODE=0` again.
7. Cron recovery: leave one prepared/stale import; wait for the `*/10` cron;
   verify the watchdog logs and reconciles it.

#### Environment identity (`get_environment_info`)

The tool reports `WORKER_NAME` and `HYPERDRIVE_ID` from the Worker's vars, and
falls back to the Step 12 values when they are absent. Staging sets both, so it
reports `learn-mcp-step-12-staging` and the staging Hyperdrive id; production
keeps the documented Step 12 values without any var. The source string still
says *configured, not runtime-verified*: only `current_database()` /
`current_user` prove connectivity, and neither proves a Neon branch id.
The A8 guard checks that `HYPERDRIVE_ID` equals the `HYPERDRIVE` binding id, so
the reported id and the bound id cannot drift apart.

### A13. Rollback and cleanup (all APPROVAL REQUIRED; staging only)

Order: stop traffic/clients → worker → queue consumers → queues → Hyperdrive →
D1 → KV → Neon branch.

```powershell
cd D:\mcp-hackathon\learn-mcp\step-12-queues
# 1. Worker (removes cron, DO namespace, secrets, queue consumers)
npx wrangler delete -c .\wrangler.staging.jsonc
# or roll back to a previous staging version instead of delete:
# npx wrangler rollback --name learn-mcp-step-12-staging

# 2. Queues (purge first if any test messages remain)
npx wrangler queues delete learn-mcp-step-12-staging-imports
npx wrangler queues delete learn-mcp-step-12-staging-imports-dlq

# 3. Hyperdrive
npx wrangler hyperdrive delete <STAGING_HYPERDRIVE_ID>

# 4. D1 (destroys staging auth data)
npx wrangler d1 delete learn-mcp-step-12-staging-auth

# 5. KV
npx wrangler kv namespace delete --namespace-id <STAGING_KV_ID>
```

Neon branch deletion (`step-12-staging`) is done in the Neon console or via Neon
MCP `delete_branch` (destructive; NOT autonomous). The existing `step-12` branch
and all production resources remain untouched.

If only the Worker needs rollback, deleting/redeploying it does not touch Neon
or queues.

### A14. Approval checkpoints

Every operation below needs explicit approval:

1. Create Neon branch `step-12-staging` (uses the last free branch slot).
2. Disable the inherited `step12_connector` role on the staging branch.
3. Create/rotate the `step12_staging_connector` role and its password.
4. Run migrations 0009–0012 on the staging branch and grant DML.
5. Create Cloudflare queues `learn-mcp-step-12-staging-imports` and
   `learn-mcp-step-12-staging-imports-dlq`.
6. Create D1 `learn-mcp-step-12-staging-auth`.
7. Create KV `learn-mcp-step-12-staging-kv`.
8. Create Hyperdrive `step-12-staging-hyperdrive` (contains a DB password).
9. Apply D1 auth migrations to staging D1.
10. Set the three staging Worker secrets.
11. Deploy the staging Worker (publishes a public URL, registers cron and queue consumers).
12. Run `wrangler tail`.
13. Connect Claude/ChatGPT to staging and complete OAuth.
14. Send test queue messages / run test imports (staging only).
15. Enable test-injection vars and run DLQ/retry tests.
16. Any cleanup/delete operation (worker, queues, Hyperdrive, D1, KV, Neon branch).
17. Running the A0 code (DLQ name from config, test-only import prefix) — deploy
    them with the staging Worker, and re-deploy production only if you also want
    the override available there (it is optional; the fallback covers production).

### A15. Risks and open questions

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Free Neon branch limit (9/10 used) | only one staging branch possible | create exactly one `step-12-staging` from `step-12`; do fresh-chain replay locally |
| Same Neon project as production | wrong branch could be targeted | always use the exact branch ID/endpoint; never the `production` branch URL; verify with `inet_server_addr()` |
| Inherited `step12_connector` role on the branch | staging reachable with the production connector password | `ALTER ROLE step12_connector NOLOGIN` on the staging branch (A5) |
| Queue names are account-global and the DLQ is detected by name | staging DLQ messages handled as normal imports | fixed in A0: the handler reads `IMPORT_DLQ_QUEUE`; the guard asserts it |
| Typo or transposed resource id | staging could touch existing resources | A8 guard (shape + forbidden ids) + `hyperdrive get` origin check (A9) |
| Shared `node_modules` with Windows binaries | WSL Wrangler deploy may fail or, worse, `npm install` in WSL breaks the Windows setup | run Wrangler from PowerShell; never reinstall `node_modules` from WSL |
| Staging branch copies Step 12 data | data-handling risk if real data exists | confirm `step-12` holds demo data only before branching |
| Cron starts immediately after deploy | background activity in staging | acceptable if fully isolated; otherwise remove `triggers` for the first deploy |
| Test-injection vars left enabled | could mask real behaviour | `IMPORT_TEST_MODE=0` by default; disable after the DLQ test |
| Staging secret mismatch with URL | OAuth failure | set `BETTER_AUTH_URL` exactly to the staging origin and `MCP_RESOURCE_URL` to the staging `/mcp` |
| `get_environment_info` reports a stale Hyperdrive id | misleading verification | resolved in A0: the tool reads `WORKER_NAME`/`HYPERDRIVE_ID`; the guard checks they match the bindings |

Open questions to confirm before provisioning:

1. Is the Step 12 Neon branch safe to copy (no real customer data)?
2. Is one staging branch enough, or should the leftover branch
   `br-delicate-morning-be9ni9ax` be deleted first (requires approval)?
3. Is Claude/ChatGPT staging access to
   `learn-mcp-step-12-staging.stockroom-mcp.workers.dev` acceptable as the public
   staging URL?
4. Should the staging cron be active from the first deploy?
5. Confirm the A0 code changes reach staging before the DLQ and injection tests.

## A16 — Staging stack deployed and E2E verified (2026-12-07)

Everything below is staging-only. Production resources
(`learn-mcp-step-12`, queue `15ace257…`, Hyperdrive `a9f5a1b9…`, branch
`production`) were **not** touched, and nothing was committed or pushed.

| Piece | Staging value |
| --- | --- |
| Neon branch | `step-12-staging` = `br-bold-glade-bejqgwp1` (parent `step-12` = `br-soft-night-befh09i1`) |
| Neon endpoint | `ep-empty-sun-bellx7wq.c-9.us-east-2.aws.neon.tech`, database `neondb` |
| DB role | inherited `step12_connector` set `NOLOGIN`; new `step12_staging_connector` = `LOGIN`, `NOBYPASSRLS`, no `SUPERUSER` |
| Hyperdrive | `step-12-staging-hyperdrive` = `344b25312ba943dda680ef3c67590423`, caching disabled, origin pinned to the staging endpoint, user `step12_staging_connector` |
| Worker | `learn-mcp-step-12-staging` → https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev |
| Secrets (names only) | `BETTER_AUTH_SECRET` (fresh), `BETTER_AUTH_URL`, `MCP_RESOURCE_URL` |
| Vars | `WORKER_NAME`, `HYPERDRIVE_ID`, `IMPORT_DLQ_QUEUE`, `TENANT_DB_BINDINGS=HYPERDRIVE`, `IMPORT_TEST_MODE=0` |

The owner URL, connector URL and any API key live only in git-ignored files
(`.staging-neon-owner.url`, `.staging-neon.url`, `.staging-neon.key`); no secret
was printed or committed.

### Database setup (staging branch only)

- `0009`–`0012` replayed idempotently on `neondb`; `import_batches.rows_json`
present, RLS enabled **and forced** on `imports`, `import_rows`,
`import_batches`, all counter constraints present.
- DML granted to the connector on every public table (the first E2E run caught a
missing `customers` grant, which is why the app returned
`permission denied for table customers`; grants were widened, then the run passed).

### Verification actually run

| Check | Result |
| --- | --- |
| `scripts/check-staging-config.ps1` | `staging isolation guard: OK` |
| `wrangler deploy --dry-run -c wrangler.staging.jsonc` | OK, only staging bindings |
| `GET /mcp` unauthenticated | `401` |
| `/.well-known/oauth-protected-resource/mcp` | `200`, resource = staging `/mcp` |
| Live OAuth (DCR + PKCE + sign-in + consent + token) | PASS, `scope=openid profile mcp:read` |
| `tools/list` | 26 tools, import tools present |
| `get_environment_info` | `workerName=learn-mcp-step-12-staging`, `configuredHyperdriveId=344b2531…` |
| `bulk_import_orders` (3 valid + 1 invalid row) | `queued`, 1 batch, then `completed_with_errors`: 3 successful / 1 failed |
| Queue retry → DLQ | with `IMPORT_TEST_MODE=1`, `IMPORT_TEST_TRANSIENT=1`: 4 transient injections (1 + 3 retries), message delivered to `…-imports-dlq`, DLQ consumer finalized the import as `failed` |
| `recover_import` | idempotent, `action=skipped`, `note=Import already terminal.` |
| Unknown import id | `isError: true` (no cross-tenant leak) |
| RLS on staging DB as `step12_staging_connector` | own org: 2 imports / 8 rows; other tenant: 0 / 0; `rolbypassrls=false` |
| Cron | trigger registered (`*/10 * * * *`); the staging KV namespace contains `recovery:org_cursor` = the test org id, written by the `scheduled` handler, so the cron path really ran |
| Cron reconcile-on-tick (2026-12-08) | **PASS** — see “Cron stale-import reconciliation” below |

`scripts/staging-e2e.mjs` reproduces the whole OAuth + MCP run:

```powershell
$env:STAGING_BASE="https://learn-mcp-step-12-staging.stockroom-mcp.workers.dev"
$env:STAGING_EMAIL="staging-e2e@stockroom.test"
$env:STAGING_PASSWORD="…"   # staging test account only
node scripts/staging-e2e.mjs
```

### Residual state and limits

- Test data (imports, batches, rows, seeded customers/products/categories and
the `stg-*` orders) was deleted after the run; the staging test account
`staging-e2e@stockroom.test` and its company `DKGq7i8g46AmnFAcvPsArxPSb7Ii3Pl2`
were kept so the E2E can be re-run.
- `IMPORT_TEST_MODE` is back to `0` and the worker was redeployed after the DLQ test.
- Free Neon branch quota is now 10/10; no further branch can be created without
deleting one (requires separate approval).

### Cron stale-import reconciliation (2026-12-08, staging only)

The watchdog’s reconcile-on-tick path is now proven end to end on staging, not just
in unit tests. Fixture: `imp-cron-stale-test` (org `DKGq7i8g46AmnFAcvPsArxPSb7Ii3Pl2`,
owner `gp48QupPuLIXtyFzXokHF9gIBAsRwrXe`), one batch (rows 2–3, `rows_json` payload),
two `pending` `import_rows`, a throwaway customer/product/category (`*-cron-stale-test`).
It reproduces the documented crash window: `imports.status='queued'`,
`enqueue_state='enqueuing'`, `import_batches.status='prepared'`, and `updated_at`
backdated 15 minutes (the staleness threshold is 120 s). No code or config was changed
for the test and `IMPORT_TEST_MODE` stayed `0`.

| Observation | Evidence |
| --- | --- |
| Fixture written | 08:46:44 UTC; import `queued`, `enqueue_state=enqueuing`, `updated_at=08:31:55`, batch `prepared`, lease `-`, rows `2:pending,3:pending` |
| Real scheduled invocation | `wrangler tail` JSON: `event.cron="*/10 * * * *"`, `scheduledTime=1796719827000` (08:50:27 UTC), `outcome=ok`, `wallTime=3755 ms`, no exceptions/logs |
| Batch re-enqueued by cron | `status=enqueued`, `enqueued_at=08:50:30`, `attempts=0`, `lease=-` |
| Queue delivery to consumer | tail JSON queue event, `queue=learn-mcp-step-12-staging-imports`, `batchSize=1` |
| Rows processed | `2:succeeded,3:succeeded`; two orders `CRON-STALE-TEST-1/paid`, `CRON-STALE-TEST-2/paid` |
| Final import state | `completed`, `processed=2 ok=2 failed=0`, `completed_at=08:51:04`, import lease `-` |

The counters match the constraint set, both leases were released by the owner-checked
`release*Lease` paths, and no retry was needed (`attempts=0`). Production was never
contacted.

Cleanup (staging only, after explicit approval on 2026-12-08): the fixture import
(cascading its batch and two `import_rows`), both `CRON-STALE-TEST-*` orders and their
items, and the throwaway customer/product/category were deleted. Final staging counts:
`imports=0`, `import_batches=0`, `import_rows=0`, no `CRON-STALE-TEST-*` rows; the seeded
data is unchanged (20 customers, 22 products, 381 orders). The staging test account and
company were kept so the E2E can be re-run.

### Migration history on the staging branch

`br-bold-glade-bejqgwp1` / `neondb` (verified via `neon.endpoint_id`
`ep-empty-sun-bellx7wq`): `schema_migrations` records `0001`–`0009` only. `0010`–`0012`
were applied out of band with `psql -f` (not through `scripts/migrate.mjs`), so they are
not recorded as rows. No migration was re-applied. Their effects were verified directly
instead:

| Migration | Effect present on staging |
| --- | --- |
| `0010_import_recovery.sql` | `import_batches` table + indexes; `imports` lease/enqueue/counter columns with the `enqueue_state` CHECK; RLS enabled and forced on `import_batches` |
| `0011_import_counter_constraints.sql` | all five CHECKs: `processed_rows_le_total`, `successful_rows_le_total`, `failed_rows_le_total`, `success_plus_failed_le_total`, `processed_eq_success_plus_failed` |
| `0012_import_batch_payload.sql` | `import_batches.rows_json jsonb NOT NULL` (default `[]`), which the cron fixture used as the resend payload |

If the staging DB is ever recreated, run `npm run migrate` (it records every file) rather
than `psql -f`, so the history stays complete.

### Final local checks (2026-12-08)

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS, exit 0 |
| `npm test` | PASS, 16 files / 219 tests (0 failures) |
| `npm run build:widgets` | PASS (3 widgets) |
| `scripts/check-staging-config.ps1` | PASS, `staging isolation guard: OK` |
| `wrangler deploy --dry-run -c wrangler.staging.jsonc` | PASS, staging bindings only (D1/D1 queue/KV/Hyperdrive `344b2531…`, `IMPORT_TEST_MODE=0`) |
| `npm run test:integration` (local Postgres) | **PASS, 20/20** against a throwaway PostgreSQL 16.15 cluster (`initdb` in `/tmp/step12-pg`, port 55432, `LOCAL_PG_URL` = superuser login, `LOCAL_PG_CONNECTOR_URL` = `step12_connector` `NOBYPASSRLS`); includes fresh-migration, upgrade 0009→0012, real SQL counters/finalize/refuse, reconcile re-enqueue, lease owner/expiry and four concurrency races |
| `npm run test:integration` (whole config) | **partial**: 20 passed, 18 skipped; the `step09-live` and `step10-live` suites fail at load with a suite-level `TypeError` because their own branch URLs (`DATABASE_URL` / `CONNECTOR_DATABASE_URL`) are absent — env-gated helpers for earlier steps, no Step 12 assertion involved, and no remote database was contacted |

Production and steps 01–11: `wrangler deployments list` for `learn-mcp-step-12` shows its
latest deployment on 2026-12-07T11:17Z (before this staging work), `wrangler.jsonc` is
unchanged (mtime 2026-12-07), and the only working-tree change outside `step-12-queues/`
is the pre-existing `step-11-durable-objects/README.md` edit, which was left as is. Nothing
was committed or pushed.

## Reflection

(To be written by the learner in their own words: what you learned, what was
hard and how you got past it, and what you will learn next.)
