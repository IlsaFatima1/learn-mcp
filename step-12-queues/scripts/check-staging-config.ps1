# Step 12 staging configuration guard (read-only).
#
# Parses wrangler.staging.jsonc and asserts that it can only reach staging
# resources: exact worker name, exactly one Hyperdrive, no dedicated-tenant
# binding, both staging queue names, the corrected DLQ name, no production
# queue names or IDs, well-formed IDs, and identity vars that match bindings.
#
# It never contacts Cloudflare and changes nothing. Run it before every staging
# deploy, and before the dry run:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-staging-config.ps1
#
# Optional first argument: path to a config (default ..\wrangler.staging.jsonc).

$ErrorActionPreference = 'Stop'

$cfgPath = if ($args.Count -ge 1) { $args[0] } else { Join-Path $PSScriptRoot '..\wrangler.staging.jsonc' }
if (-not (Test-Path $cfgPath)) { throw "staging config not found: $cfgPath" }

# The file is JSONC. Only full-line // comments are used, so strip those and
# keep string values (which may legitimately contain // later) untouched.
$raw = ((Get-Content $cfgPath) | Where-Object { $_.TrimStart() -notmatch '^//' }) -join "`n"
$cfg = $raw | ConvertFrom-Json

# 1. Worker name is exact (catches a copy of the production config)
if ($cfg.name -ne 'learn-mcp-step-12-staging') {
  throw "worker name is '$($cfg.name)', expected 'learn-mcp-step-12-staging'"
}

# 2. Exactly one Hyperdrive entry, bound as HYPERDRIVE, with a well-formed id
if (@($cfg.hyperdrive).Count -ne 1) { throw "expected exactly 1 hyperdrive entry, found $(@($cfg.hyperdrive).Count)" }
if ($cfg.hyperdrive[0].binding -ne 'HYPERDRIVE') { throw "hyperdrive binding is '$($cfg.hyperdrive[0].binding)'" }
if ($cfg.hyperdrive[0].id -notmatch '^[0-9a-f]{32}$') { throw 'hyperdrive id is not a 32-character hex id (placeholder, transposed or truncated?)' }

# 3. No dedicated-tenant binding at all
if ($raw -match 'TENANT_DB_DEDICATED_A') { throw 'staging config must not reference TENANT_DB_DEDICATED_A' }
if ($cfg.vars.TENANT_DB_BINDINGS -ne 'HYPERDRIVE') { throw "TENANT_DB_BINDINGS is '$($cfg.vars.TENANT_DB_BINDINGS)', expected HYPERDRIVE" }

# 4. Both staging queues present, wired to the corrected DLQ name
$producer = @($cfg.queues.producers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports' })
if ($producer.Count -ne 1 -or $producer[0].binding -ne 'ORDER_IMPORTS') { throw 'producer must bind ORDER_IMPORTS to learn-mcp-step-12-staging-imports' }
$consumer = @($cfg.queues.consumers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports' })
if ($consumer.Count -ne 1) { throw 'missing consumer for learn-mcp-step-12-staging-imports' }
if ($consumer[0].dead_letter_queue -ne 'learn-mcp-step-12-staging-imports-dlq') {
  throw "dead_letter_queue is '$($consumer[0].dead_letter_queue)', expected 'learn-mcp-step-12-staging-imports-dlq'"
}
$dlqConsumer = @($cfg.queues.consumers | Where-Object { $_.queue -eq 'learn-mcp-step-12-staging-imports-dlq' })
if ($dlqConsumer.Count -ne 1) { throw 'missing consumer for learn-mcp-step-12-staging-imports-dlq' }
foreach ($q in @('learn-mcp-step-12-order-imports', 'learn-mcp-step-12-order-imports-dlq')) {
  if ($raw -match [regex]::Escape($q)) { throw "staging config references production queue $q" }
}

# 5. Resource ids have the right shape and are not any production id
$forbiddenIds = @(
  'a9f5a1b9774448a1bb15adab0c2e2470',     # step-12-hyperdrive
  '2255517fd3b1476c9b8de63662fb64f9',     # TENANT_DB_DEDICATED_A
  '1f09fa5d-d0c3-4abc-9c2c-d2a227ee31c0', # shared D1
  'f02f514c798f4039a80db9dad75af38e'      # shared KV
)
foreach ($id in $forbiddenIds) {
  if ($raw -match [regex]::Escape($id)) { throw "staging config references production id $id" }
}
if (@($cfg.d1_databases).Count -ne 1) { throw 'expected exactly 1 D1 database' }
if ($cfg.d1_databases[0].database_id -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') {
  throw 'D1 database_id is not a UUID (placeholder, transposed or truncated?)'
}
if (@($cfg.kv_namespaces).Count -ne 1) { throw 'expected exactly 1 KV namespace' }
if ($cfg.kv_namespaces[0].id -notmatch '^[0-9a-f]{32}$') { throw 'KV id is not a 32-character hex id (placeholder, transposed or truncated?)' }

# 6. No placeholders survive
if ($raw -match '<STAGING_') { throw 'placeholders remain in wrangler.staging.jsonc' }

# 7. DLQ-name and environment-identity vars match the resources they describe
if ($cfg.vars.IMPORT_DLQ_QUEUE -ne 'learn-mcp-step-12-staging-imports-dlq') {
  throw "IMPORT_DLQ_QUEUE is '$($cfg.vars.IMPORT_DLQ_QUEUE)', expected 'learn-mcp-step-12-staging-imports-dlq'"
}
if ($cfg.vars.WORKER_NAME -ne 'learn-mcp-step-12-staging') { throw "WORKER_NAME is '$($cfg.vars.WORKER_NAME)'" }
if ($cfg.vars.HYPERDRIVE_ID -ne $cfg.hyperdrive[0].id) { throw 'HYPERDRIVE_ID var must equal the HYPERDRIVE binding id' }

Write-Output 'staging isolation guard: OK'
