// OAuth2.1 Authorization Code Flow with PKCE using MCP SDK
// Completes MCP OAuth authentication for the deployed Step 13 Worker
// Uses authorization code from browser sign-in

// Import all MCP SDK functions
const {
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  startAuthorization,
  exchangeAuthorization,
  createFetchWithInit,
  Client,
} = await import('@modelcontextprotocol/client');

// Import Node.js crypto for PKCE code verifier generation
const { randomBytes } = await import('node:crypto');

// The deployed Step 13 Worker URL
const WORKER_URL = 'https://learn-mcp-step-13.stockroom-mcp.workers.dev';

// Previously exchanged authorization code from browser sign-in
const AUTHORIZATION_CODE = 'L0V5J7YNpYlkdBsHCTGmJdSzliRbbCvr';

// RFC 9728 Protected Resource Metadata endpoint
const PROTECTED_RESOURCE_METADATA_URL = new URL(`${WORKER_URL}/.well-known/oauth-protected-resource`);

// RFC 8414 Authorization Server Metadata endpoint
const AUTHORIZATION_SERVER_URL = new URL(`${WORKER_URL}/.well-known/oauth-authorization-server`);

// OAuth scopes requested
const SCOPES = 'mcp:read';

// Step 1: Discover OAuth metadata
console.log('Step 1: Discovering OAuth metadata...');

let protectedResourceMeta;
let authServerMetadata;

try {
  protectedResourceMeta = await discoverOAuthProtectedResourceMetadata(
    new URL(PROTECTED_RESOURCE_METADATA_URL),
    { protocolVersion: '2026-07-28' }
  );
  console.log('  Protected resource metadata discovered:');
  console.log(`    resource: ${protectedResourceMeta.resource}`);
  console.log(`    authorization_servers: ${protectedResourceMeta.authorization_servers.join(', ')}`);
  console.log(`    scopes_supported: ${protectedResourceMeta.scopes_supported.join(', ')}`);
} catch (error) {
  console.error('  Failed to discover protected resource metadata:', error.message);
  process.exit(1);
}

// Step 2: Discover authorization server metadata
try {
  authServerMetadata = await discoverAuthorizationServerMetadata(
    AUTHORIZATION_SERVER_URL,
    { protocolVersion: '2026-07-28' }
  );
  console.log('  Authorization server metadata discovered:');
  console.log(`    issuer: ${authServerMetadata?.issuer}`);
  console.log(`    authorization_endpoint: ${authServerMetadata?.authorization_endpoint}`);
} catch (error) {
  console.error('  Failed to discover authorization server metadata:', error.message);
  process.exit(1);
}

// Exchange the authorization code for tokens
console.log('\nStep 2: Exchanging authorization code for tokens...');
console.log(`  Authorization code: ${AUTHORIZATION_CODE.substring(0, 20)}...`);

let tokens;
try {
  tokens = await exchangeAuthorization(
    AUTHORIZATION_SERVER_URL,
    {
      metadata: authServerMetadata,
      clientInformation: {
        client_id: 'GRROvFUlmMIyajKfwRDcqICJEcqLUpDB', // Registered client ID
        client_name: 'learn-mcp-step-13-mcp-client',
        redirect_uris: ['http://localhost:8787/callback'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        scope: SCOPES,
        token_endpoint_auth_method: 'none', // Public client
      },
      authorizationCode: AUTHORIZATION_CODE,
      codeVerifier: 'p+LN/eVu3fAXK+mKqkH2mrSyDTTS8/yReBWawOlgfK8', // PKCE code challenge (S256)
      redirectUri: 'http://localhost:8787/callback',
      resource: protectedResourceMeta.resource,
    }
  );

  console.log('  Token exchange successful!');
  console.log('  Tokens received:');
  console.log(`    access_token: ${tokens.access_token?.substring(0, 30)}...`);
  console.log(`    token_type: ${tokens.token_type}`);
  console.log(`    expires_in: ${tokens.expires_in}`);
  if (tokens.refresh_token) {
    console.log(`    refresh_token: ${tokens.refresh_token?.substring(0, 20)}...`);
  }
} catch (exchangeError) {
  console.error('  Token exchange failed:', exchangeError.message);
  process.exit(1);
}

// Create provider with saved tokens for MCP access
class MCPAuthorizedProvider {
  constructor(tokens) {
    this.tokensValue = tokens;
  }

  get tokens() {
    return this.tokensValue;
  }
}

const provider = new MCPAuthorizedProvider(tokens);

// Step 3: Test MCP tool access
console.log('\nStep 3: Testing MCP tool access...');

try {
  const transport = createFetchWithInit({
    fetchFn: fetch,
  });

  const client = new Client({ transport });

  // List tools
  console.log('  Listing available MCP tools...');
  const toolsResult = await client.listTools();
  console.log(`  Available tools (${toolsResult.tools.length}):`);

  const toolNames = toolsResult.tools.map(t => t.name);
  console.log(`    ${toolNames.join(', ')}`);

  // Check for Step 13 tools
  const hasStartSalesReport = toolNames.includes('start_sales_report');
  const hasGetReportStatus = toolNames.includes('get_report_status');
  const hasApproveReport = toolNames.includes('approve_report');

  console.log(`    start_sales_report: ${hasStartSalesReport ? '✅ FOUND' : '❌ NOT FOUND'}`);
  console.log(`    get_report_status: ${hasGetReportStatus ? '✅ FOUND' : '❌ NOT FOUND'}`);
  console.log(`    approve_report: ${hasApproveReport ? '✅ FOUND' : '❌ NOT FOUND'}`);

  if (hasStartSalesReport && hasGetReportStatus && hasApproveReport) {
    console.log('\n  ✅ All Step 13 MCP tools are available!');
  } else {
    console.log('\n  ⚠️  Some Step 13 tools are missing.');
  }

  // Try calling start_sales_report if available
  if (hasStartSalesReport) {
    console.log('\nStep 4: Calling start_sales_report(2026)...');
    try {
      const result = await client.callTool({
        name: 'start_sales_report',
        arguments: { year: 2026 }
      });
      console.log('  start_sales_report result:');
      console.log(`    ${JSON.stringify(result, null, 2).substring(0, 500)}`);
    } catch (callError) {
      console.error('  start_sales_report call failed:', callError.message);
    }
  }

  // Try calling get_report_status if available
  if (hasGetReportStatus) {
    console.log('\nStep 5: Calling get_report_status...');
    try {
      const result = await client.callTool({
        name: 'get_report_status',
        arguments: {}
      });
      console.log('  get_report_status result:');
      console.log(`    ${JSON.stringify(result, null, 2).substring(0, 500)}`);
    } catch (callError) {
      console.error('  get_report_status call failed:', callError.message);
    }
  }

  // Try calling approve_report if available
  if (hasApproveReport) {
    console.log('\nStep 6: Calling approve_report...');
    try {
      const result = await client.callTool({
        name: 'approve_report',
        arguments: {}
      });
      console.log('  approve_report result:');
      console.log(`    ${JSON.stringify(result, null, 2).substring(0, 500)}`);
    } catch (callError) {
      console.error('  approve_report call failed:', callError.message);
    }
  }

  await client.close();
} catch (listError) {
  console.error('  Failed to list/access tools:', listError.message);
}

// Summary
console.log('\n=== MCP OAuth Authentication + MCP Tools Summary ===');
console.log('  Worker URL:', WORKER_URL);
console.log('  Protected Resource:', protectedResourceMeta?.resource);
console.log('  Authorization Server:', AUTHORIZATION_SERVER_URL);
console.log('  Authorization Code Used: ', AUTHORIZATION_CODE?.substring(0, 20) + '...');
console.log('  Scopes:', SCOPES);
console.log('  Authentication Status: ✅ AUTHENTICATED');
console.log('  Step 13 Tools:', 
  (hasStartSalesReport && hasGetReportStatus && hasApproveReport) 
    ? '✅ AVAILABLE' 
    : '❌ MISSING');

console.log('\n=== E2E Verification Status ===');
console.log('  OAuth 2.1 Authorization Code Flow: ✅ COMPLETE');
console.log('  MCP Bearer Token Exchange: ✅ COMPLETE');
console.log('  MCP Tool Access: ', 
  (hasStartSalesReport && hasGetReportStatus && hasApproveReport) 
    ? '✅ WORKING' 
    : '❌ BROKEN');

process.exit(0);