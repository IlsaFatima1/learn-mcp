# TENANCY.md — Step 07 Multi-Tenant Decision Record

## Stockroom's ask

Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and a single leak between them would end Stockroom's business.

## Isolation model comparison

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance / enterprise fit | When to use |
|---|---|---:|---|---|---|---|
| **Shared schema + RLS** | Strong logical isolation if RLS is forced on every table and tenant is set per transaction | Lowest | One migration run per shared DB | Possible; needs per-company limits/quotas | Good for most SaaS tenants; some enterprises require physical isolation | Default for many small/medium companies |
| **Schema per tenant** | Better logical separation than shared schema; weaker physical isolation than DB-per-tenant | Medium | More complex; schema-qualified migrations or per-schema runs | Reduced, still same DB | Sometimes acceptable, but operationally fiddly on Neon/Postgres | Bridge option when tenants need some separation but not dedicated DB |
| **Database (or Neon project) per tenant** | Strong physical isolation | Highest | Must run on every tenant DB; needs migration orchestration | Isolated | Best for enterprise/compliance/custom sign-in/data residency needs | Large/enterprise/compliance tenants, dedicated tier |

## Decision

Stockroom uses **shared schema with PostgreSQL row-level security (RLS)** for most companies, and a **dedicated Neon database** for the enterprise tier.

- **Shared tier (default):** All business rows carry `org_id`. RLS is enabled and forced on every business table. The Worker sets `app.tenant_id` with `SELECT set_config('app.tenant_id', $1, true)` inside a transaction so pooled connections cannot leak tenant state.
- **Dedicated tier:** Enterprise tenants get their own Neon database and Hyperdrive config/binding. The same numbered SQL migrations are applied to shared and dedicated databases. Tools do not know which tier they use; the tenant router selects the database.

## Tenant context

Resolved once per authenticated MCP request from verified identity and trusted D1 membership:

```ts
type TenantContext = {
  userId: string;
  email?: string;
  orgId: string;
  role: "admin" | "member";
  tier: "shared" | "dedicated";
  databaseBinding?: string | null;
};
```

Rules:
- Company comes only from verified token claims and/or trusted D1 membership. No tool accepts `org_id` or `user_id` input.
- If a verified access-token organization claim is present (`activeOrganizationId`, `organizationId`, `orgId`, or `org_id`), it is used only after membership is rechecked in D1 for that org.
- If no verified org claim is present and the user has exactly one membership, that single membership is used. If multiple memberships exist and no verified org claim is present, the request fails closed and the user must reconnect with a company-bound token.
- Membership and role are re-checked on every request from D1. Removed member or demoted admin loses access on the next call.
- Tenant is set per transaction for Postgres RLS (`set_config(..., true)`).
- Dedicated DB routing uses an explicit binding allowlist (`TENANT_DB_BINDINGS`, default `HYPERDRIVE`); unexpected/missing/invalid bindings fail safely.

## Where tenant context is carried

| Place | How tenant is carried |
|---|---|
| MCP tool/resource/prompt handlers | `TenantContext` resolved in handler factory; passed to business functions |
| Postgres queries | `forTenant(ctx, ...)` / `tenantQuery(ctx, ...)` sets `app.tenant_id` per transaction |
| Tenant router | `getDatabaseUrl(ctx)` selects shared Hyperdrive/DATABASE_URL or dedicated binding |
| KV settings cache | `tenantKey(ctx, "settings")` => `org:<orgId>:settings` |
| Durable Object names (future steps) | `tenantObjectName(ctx, name)` => `org:<orgId>:user:<userId>:<name>` |
| Queue/Workflow/task/event messages (future steps) | `TenantEnvelope { orgId, userId, requestId }` |
| Logs | Include request/org context; do not log secrets/tokens/raw PII unnecessarily |

## Helpers

- `tenantKey(ctx, ...parts)` — company-scoped KV/cache key.
- `tenantObjectName(ctx, name?)` — company+user scoped Durable Object name.
- `tenantEnvelope(ctx, requestId)` — envelope for background work.
- `forTenant(ctx, fn)` / `tenantQuery(ctx, sql, params)` — transaction-local tenant routing + RLS.

## Company lifecycle

- **Create/list:** Better Auth organization plugin manages companies; `list_my_companies` shows memberships and tells user to reconnect to switch company. No tool changes the company a token speaks for.
- **Invite/remove:** `invite_member` and `remove_member` are admin-only. Removal deletes membership; next request re-checks membership and denies access.
- **Close company:** operational/admin process; not automated in this step. Data deletion/retention should follow customer agreement.

## Per-company settings

`get_company_settings` / `update_company_settings` (admin-only) store settings in D1 `company_settings` and cache in KV under `org:<orgId>:settings`. Cache is deleted on update.

## Test results

| Suite | Status | Notes |
|---|---:|---|
| `npm run typecheck` | PASS | `wrangler types && tsc` clean in `step-07-multi-tenancy` |
| `npm test` | PASS | 6 files, 65 tests passed (includes Step 07 tenant/binding/admin tests, tenancy model suite, carried Step 04/05/06 tests) |
| `npm run deploy -- --dry-run` | PASS | Bundle built; bindings show shared D1 `learn-mcp-step-04-auth` and placeholder `SETTINGS_KV` |
| `npm run test:integration` | PASS (Step 15) | `tests/integration/step15-events-db.integration.spec.ts` ran against the real `step-15` Neon branch with the real `step15_app` (NOBYPASSRLS) role: 8/8 passed. Forced RLS on `outbox_events` and `sales_threshold_state`, no rows with no tenant context, cross-tenant reads filtered, cross-tenant insert rejected by `WITH CHECK`, one threshold event per company-month, stale lease cannot mark delivered, and the app role has no DDL rights. |

The local cross-tenant suite also includes **model/simulation-based** tests; Step 15 adds the real-Postgres run above.
