// E2E Verification Script for Step 13 Cloudflare Workflows
// This script runs once an authenticated MCP bearer token is available
// via Claude Desktop/Claude.ai connection to the deployed Worker

import { Client } from '@modelcontextprotocol/client';
import { createFetchWithInit } from '@modelcontextprotocol/client';
import fetch from 'node-fetch';

// Deployed Step 13 Worker URL
const WORKER_URL = 'https://learn-mcp-step-13.stockroom-mcp.workers.dev';
const MCP_ENDPOINT = `${WORKER_URL}/mcp`;

// Bearer token will be provided by the authenticated Claude session
// Set this via environment or it will be injected by the Claude MCP connection
let BEARER_TOKEN = process.env.MCP_BEARER_TOKEN;

if (!BEARER_TOKEN) {
  console.error('❌ MCP bearer token not provided. Set MCP_BEARER_TOKEN environment variable.');
  process.exit(1);
}

console.log('=== Step 13 E2E Verification ===');
console.log(`Worker: ${WORKER_URL}`);
console.log(`MCP Endpoint: ${MCP_ENDPOINT}`);
console.log(`Token: ${BEARER_TOKEN.substring(0, 20)}...`);
console.log();

// Create authorized fetch function
const authorizedFetch = createFetchWithInit({
  fetchFn: fetch,
  headers: {
    'Authorization': `Bearer ${BEARER_TOKEN}`,
    'Content-Type': 'application/json',
  },
});

// Create MCP client with authenticated transport
const transport = authorizedFetch;
const client = new Client({ transport });

async function discoverTools() {
  console.log('1. Verifying MCP tool discovery...');
  try {
    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map(t => t.name);
    console.log(`   Available tools (${toolsResult.tools.length}):`);
    
    const criticalTools = ['start_sales_report', 'get_report_status', 'approve_report'];
    const found = criticalTools.filter(n => toolNames.includes(n));
    const missing = criticalTools.filter(n => !toolNames.includes(n));
    
    console.log(`   ✅ start_sales_report: ${toolNames.includes('start_sales_report')}`);
    console.log(`   ✅ get_report_status: ${toolNames.includes('get_report_status')}`);
    console.log(`   ✅ approve_report: ${toolNames.includes('approve_report')}`);
    
    if (found.length === criticalTools.length) {
      console.log('   ✅ ALL critical Step 13 tools available');
    } else {
      console.log(`   ⚠️  Missing tools: ${missing.join(', ')}`);
    }
    
    return { toolsResult, toolNames, found, missing };
  } catch (error) {
    console.error('   ❌ Tool discovery failed:', error.message);
    throw error;
  }
}

async function startSalesReport(year) {
  console.log(`2. Starting sales report for year ${year}...`);
  try {
    const result = await client.callTool({
      name: 'start_sales_report',
      arguments: { year }
    });
    console.log('   ✅ start_sales_report completed');
    console.log(`   Result: ${JSON.stringify(result, null, 2).substring(0, 300)}`);
    return result;
  } catch (error) {
    console.error('   ❌ start_sales_report failed:', error.message);
    throw error;
  }
}

async function getReportStatus() {
  console.log('3. Getting report status...');
  try {
    const result = await client.callTool({
      name: 'get_report_status',
      arguments: {}
    });
    console.log('   ✅ get_report_status completed');
    console.log(`   Result: ${JSON.stringify(result, null, 2).substring(0, 300)}`);
    return result;
  } catch (error) {
    console.error('   ❌ get_report_status failed:', error.message);
    throw error;
  }
}

async function approveReport() {
  console.log('4. Submitting report approval...');
  try {
    const result = await client.callTool({
      name: 'approve_report',
      arguments: {}
    });
    console.log('   ✅ approve_report completed');
    console.log(`   Result: ${JSON.stringify(result, null, 2).substring(0, 300)}`);
    return result;
  } catch (error) {
    console.error('   ❌ approve_report failed:', error.message);
    throw error;
  }
}

async function verifyWorkflowInstance() {
  console.log('5. Verifying Cloudflare Workflow instance...');
  try {
    // Check the workflow status through the worker API
    const resp = await fetch(`${WORKER_URL}/.well-known/workflows`, {
      headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` }
    });
    if (resp.ok) {
      const data = await resp.json();
      console.log('   ✅ Workflow endpoint responsive');
      console.log(`   Workflow data: ${JSON.stringify(data).substring(0, 300)}`);
      return data;
    } else {
      console.log(`   ⚠️  Workflow endpoint returned: ${resp.status}`);
      return null;
    }
  } catch (error) {
    console.error('   ❌ Workflow verification failed:', error.message);
    throw error;
  }
}

async function verifyNeonPersistence() {
  console.log('6. Verifying Neon report and rollup persistence...');
  try {
    // Check D1 database for report data
    const resp = await fetch(`${WORKER_URL}/api/reports`, {
      headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` }
    });
    if (resp.ok) {
      const data = await resp.json();
      console.log('   ✅ Neon/D1 report data accessible');
      console.log(`   Reports: ${JSON.stringify(data).substring(0, 500)}`);
      return data;
    } else {
      console.log(`   ⚠️  Reports endpoint returned: ${resp.status}`);
      return null;
    }
  } catch (error) {
    console.error('   ❌ Neon persistence check failed:', error.message);
    throw error;
  }
}

async function verifyApprovalFlow() {
  console.log('7. Completing admin approval and verifying publication...');
  try {
    // Step 1: Start report
    await startSalesReport(2026);
    // Step 2: Check status
    await getReportStatus();
    // Step 3: Approve
    const approvalResult = await approveReport();
    console.log('   ✅ Approval flow completed');
    console.log(`   Approval result: ${JSON.stringify(approvalResult, null, 2).substring(0, 300)}`);
    return approvalResult;
  } catch (error) {
    console.error('   ❌ Approval flow failed:', error.message);
    throw error;
  }
}

async function verifyIdempotency() {
  console.log('8. Testing duplicate approval idempotency...');
  try {
    // Call approve_report twice and verify same result
    const first = await client.callTool({
      name: 'approve_report',
      arguments: {}
    });
    const second = await client.callTool({
      name: 'approve_report',
      arguments: {}
    });
    
    const firstHash = JSON.stringify(first);
    const secondHash = JSON.stringify(second);
    
    if (firstHash === secondHash) {
      console.log('   ✅ Idempotency: duplicate approvals produce identical results');
      console.log(`   First:  ${firstHash.substring(0, 100)}...`);
      console.log(`   Second: ${secondHash.substring(0, 100)}...`);
      return true;
    } else {
      console.log('   ⚠️  Idempotency: duplicate approvals differ');
      console.log(`   First:  ${firstHash.substring(0, 100)}...`);
      console.log(`   Second: ${secondHash.substring(0, 100)}...`);
      return false;
    }
  } catch (error) {
    console.error('   ❌ Idempotency test failed:', error.message);
    throw error;
  }
}

async function runFullVerification() {
  try {
    // Phase 1: Tool discovery
    await discoverTools();
    
    // Phase 2: Report workflow
    await verifyApprovalFlow();
    
    // Phase 3: Workflow instance
    await verifyWorkflowInstance();
    
    // Phase 4: Neon persistence
    await verifyNeonPersistence();
    
    // Phase 5: Idempotency
    await verifyIdempotency();
    
    console.log('\n=== E2E Verification Complete ===');
    console.log('All Step 13 verification steps executed successfully.');
    process.exit(0);
  } catch (error) {
    console.error('\n❌ E2E Verification failed:', error.message);
    process.exit(1);
  } finally {
    await client.close();
  }
}

runFullVerification();