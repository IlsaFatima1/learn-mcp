param(
  [Parameter(Mandatory = $true)][string]$WorkerName,
  [string]$BaseUrl
)

$ErrorActionPreference = "Stop"

if (-not $BaseUrl) {
  $BaseUrl = "https://$WorkerName.stockroom-mcp.workers.dev"
}

$mcpUrl = "$BaseUrl/mcp"

Write-Host "Configuring Worker: $WorkerName"
Write-Host "BETTER_AUTH_URL  = $BaseUrl"
Write-Host "MCP_RESOURCE_URL = $mcpUrl"
Write-Host ""
Write-Host "Setting public URL secrets..."
$BaseUrl | npx wrangler secret put BETTER_AUTH_URL --name $WorkerName
$mcpUrl | npx wrangler secret put MCP_RESOURCE_URL --name $WorkerName

Write-Host ""
Write-Host "BETTER_AUTH_SECRET must match the shared D1 auth secret used by other steps."
Write-Host "You will be prompted to paste it interactively (value is not printed)."
npx wrangler secret put BETTER_AUTH_SECRET --name $WorkerName

Write-Host ""
Write-Host "If this step uses Neon/Postgres, also set DATABASE_URL interactively:"
Write-Host "  npx wrangler secret put DATABASE_URL --name $WorkerName"
Write-Host ""
Write-Host "Verify names only:"
Write-Host "  npx wrangler secret list --name $WorkerName"
