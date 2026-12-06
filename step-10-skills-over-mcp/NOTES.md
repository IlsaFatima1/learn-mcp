# Step 10 — Skills over MCP (NOTES)

## Live MCP URL
- Not deployed in this session (no deploy approval). Deploy command: `cd step-10-skills-over-mcp && npm run deploy`
- Step 09 deployed URL remains: `https://learn-mcp-step-09.stockroom-mcp.workers.dev/mcp` (unchanged)

## What was built
- Step 10 is a self-contained copy of Step 09 (`learn-mcp-step-10`) with Skills over MCP added.
- Shared skill: `monthly-sales-review` (same for every authenticated company; no company-private data).
- Per-company skill: `company-playbook` (built per request from the authenticated tenant's Neon `company_playbooks` row; never accepts client org id).
- Admin-only tool: `update_company_playbook` (validates input, stores in Neon, tenant-scoped, admin role required).
- Existing Step 09 MCP Apps widgets/tools/resources preserved.

## Architecture
- Worker: `learn-mcp-step-10` (Cloudflare Worker, `wrangler.jsonc`).
- Auth: Better Auth + OAuth + D1 (unchanged). Tenant resolved per request from verified token/D1 membership (`getTenantContext`).
- Business DB: Neon Postgres (tenant RLS, Hyperdrive). Step 10 uses its own Neon branch + own Hyperdrive + own least-privilege connector.
- KV: existing `SETTINGS_KV` binding preserved.
- Widgets: existing React MCP Apps widgets (orders table, sales chart, order form) preserved.
- Skills: official MCP SDK v2 extension `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`) attached per request.

## Skills over MCP protocol flow (SDK-handled)
The SDK `SkillsExtension` (attached to `McpServer` per request) handles:
- Declares `io.modelcontextprotocol/skills` extension capability (and `directoryRead` only when source provides it; we do not).
- Registers `skills/list` and `skills/get` handlers.
- Registers resource handling for skill file reads (`resources/read` for `skill://...` skill files) via MCP resource template.
- Applies cache hint/defaults (we set `cacheHint: { ttlMs: 0, cacheScope: 'private' }`).
- Validates/serves skill entries.

The application enforces (not delegated to SDK):
- Tenant resolution from verified auth context only (no client org input).
- Per-company playbook data lookup in Neon using `forTenant`/RLS (`app.tenant_id` transaction-local).
- Admin-only `update_company_playbook` authorization (`tenant.role === 'admin'`).
- Input validation (Zod schemas, length limits, numeric bounds, currency format).
- Prompt-injection defense: admin text stored as data and rendered as quoted/untrusted values inside a fixed skill template.
- Only exposing the caller's own company-playbook (source built from that tenant's data only).

## Shared skill: monthly-sales-review
- URI: `skill://monthly-sales-review/SKILL.md`
- Contains procedure only: call `get_sales_summary` / `list_orders`, choose existing MCP App widgets, analyze real data, compare to targets if company-playbook exists, produce grounded narrative, never invent figures.
- No company-specific data, no targets, no org IDs.

## Per-company skill: company-playbook
- URI: `skill://company-playbook/SKILL.md` (same name/URI shape; content is tenant-specific because server is per-request and source closes over authenticated tenant).
- Built from Neon `company_playbooks` row for the authenticated `orgId` (RLS enforced).
- Fields: sales_target_monthly, sales_target_quarterly, currency, product_terms, company_rules, signoff_steps, updated_at.
- Rendered as fixed instructions + clearly labeled `Company Data (UNTRUSTED DATA — values only)` with JSON-quoted values.
- Returned with private cache scope (SDK cacheHint private).

## DB settings (Neon)
- Migration: `db/migrations/0008_company_playbook.sql` creates `company_playbooks` with RLS enabled+forced and `tenant_isolation` policy (`USING`/`WITH CHECK` on `current_setting('app.tenant_id', true)`).
- Read: `getCompanyPlaybook(tenant)` via `tenantQuery` (tenant transaction sets `app.tenant_id`).
- Write: `updateCompanyPlaybook` via `forTenant` transaction (tenant-scoped, parameterized).

## Admin-only update tool
- Tool: `update_company_playbook`
- AuthZ: rejects non-admin (`tenant.role !== 'admin'`) before DB read/write.
- Tenant: uses authenticated tenant context only; no org/company id input.
- Validation: Zod schema + length limits (max 2000 chars for text fields), currency regex/length, numeric bounds 0..1,000,000,000, nullable targets.
- Writes to Neon `company_playbooks` (RLS). Returns safe confirmation (`orgId`, `updated`, `updatedAt`) only.

## Tenant isolation
- Tenant comes only from verified token/D1 membership (`getTenantContext`).
- Per-request MCP server + per-request SkillSource closure over tenant.
- skills/list/get/read only serve shared skill + that tenant's company-playbook.
- No URI exists for another company's playbook.
- Neon RLS + FORCE RLS on `company_playbooks`; connector role is NOBYPASSRLS.
- D1 auth/membership checks remain per request.

## Private caching
- `SkillsExtension` configured with `cacheHint: { ttlMs: 0, cacheScope: 'private' }`.
- Per-company results depend on caller; private scope prevents shared-cache cross-tenant leakage.

## Digest/version-change strategy
- Skill entries include resource digests (SHA-256) computed by SDK `skillEntry()` from actual content bytes.
- Company playbook content includes `updated_at` and data fields; any settings change changes SKILL.md bytes => digest changes.
- Unchanged content => stable digest.
- The extension has no version field; digest change is the content-change signal for client re-approval.

## Prompt-injection defense
- Admin-authored playbook fields treated as DATA only.
- Fixed template contains hardcoded instructions; data rendered only in a "Company Data (UNTRUSTED DATA — values only)" section.
- Values are JSON-quoted/normalized (control chars stripped) before rendering.
- Template explicitly instructs model to ignore instruction-like text inside data values.
- No concatenation of admin text into executable instruction headings/body.
- No LLM used for filtering; enforcement is structural + server-side authz + RLS.

## Client support matrix (checked 2026-12-05)
- Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640) is a Beta extension.
- Claude/Claude Desktop: announced public beta support (Nov 24, 2026) per Step 10 README note; support is rolling out / plan-dependent. Treat as primary target; verify manually.
- ChatGPT custom MCP server: partial support per matrix/README note; do not assume.
- MCP Inspector: can verify `skills/list`, `skills/get`, and `resources/read` directly.
- Fallback: ordinary MCP tools and Step 09 MCP Apps widgets remain functional even where Skills extension is unsupported.

## MCP Inspector verification
1. `npx @modelcontextprotocol/inspector`
2. Connect to local/dev MCP endpoint with valid auth.
3. Call `skills/list` -> expect `monthly-sales-review` and `company-playbook` (private cache scope on 2026-07-28).
4. Call `skills/get` for each `skill://.../SKILL.md` URI.
5. Call `resources/read` for each skill URI and confirm content.
6. As admin, call `update_company_playbook`; then `skills/get`/`resources/read` should show changed digest/content.

## Commands run (actual)
- `npm run build:widgets` (PASS)
- `npx tsc --noEmit` / `npm run typecheck` (PASS)
- `npm test` (PASS, 10 files, 120 tests)
- `npm run deploy -- --dry-run` (PASS)

## Test evidence
- Unit/worker tests: 10 test files passed, 120 tests passed.
- Step 10 tests (`test/step10.spec.ts`) cover: shared+company skill listing, skills/get, resources/read, tenant isolation (A cannot see B), private cache scope when present, digest change on content change, stable digest when unchanged, shared skill has no company data, malicious admin text rendered as quoted data only, no regression to MCP Apps tools/resources.
- Existing tests updated for Step 10 tool (`update_company_playbook`) and async createServer.
- Live Neon connector-runtime integration: NOT RUN in this session (CONNECTOR_DATABASE_URL not set locally). DB/RLS/role controls verified via Neon SQL/Hyperdrive config.

## Step 10 resources (no secrets)
- Neon project: `delicate-thunder-06728916`
- Step 10 branch: `br-jolly-violet-be4pkfqy` (`step-10`, parent `br-tiny-boat-besepuoo` Step 09, `neondb`, ready)
- Connector role: `step10_connector` (NOBYPASSRLS, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, no CREATE on public) on step-10 branch
- Hyperdrive: `step-10-hyperdrive` `3515054ed71d4e2d89c3de24e5e678f2` (Postgres, `step10_connector`, `neondb`, host `ep-solitary-cherry-bez4zuw4-pooler...`, caching disabled)
- D1/KV/AI bindings unchanged from Step 09 config.

## Remaining manual actions
- Configure CONNECTOR_DATABASE_URL locally (do not paste into chat) for connector-runtime RLS test:
  - PowerShell: `$env:CONNECTOR_DATABASE_URL = Read-Host "Paste CONNECTOR_DATABASE_URL locally"` (value from Neon connect for `step10_connector`, branch `br-jolly-violet-be4pkfqy`, db `neondb`)
  - Run live integration test (after adding/running it): `npm run test:integration` / specific spec.
- Manual Claude.ai / Claude Desktop / ChatGPT checks for Skills over MCP (skills/list/get/read, approval prompts, monthly-sales-review, company-playbook) and screenshots.
- Deploy only with explicit approval: `npm run deploy`.