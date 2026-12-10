#!/usr/bin/env node
/**
 * Standalone Step 10 Skills over MCP protocol check (no auth bypass).
 * Usage:
 *   node scripts/protocol-check.mjs --url http://127.0.0.1:8790/mcp --token <ACCESS_TOKEN>
 *   node scripts/protocol-check.mjs --url http://127.0.0.1:8790/mcp --unauth-only
 * Token must be provided via env MCP_ACCESS_TOKEN or --token (do not print it).
 */
const args = process.argv.slice(2);
function arg(name){ const i=args.indexOf(name); return i>=0 ? args[i+1] : undefined; }
const baseUrl = arg('--url') || process.env.MCP_URL || 'http://127.0.0.1:8790/mcp';
const token = arg('--token') || process.env.MCP_ACCESS_TOKEN || '';
const unauthOnly = args.includes('--unauth-only');

const redacted = (s) => String(s).replace(/Bearers+[A-Za-z0-9-._~+/]+=*/g,'Bearer [REDACTED]').replace(/"access_token":"[^"]+"/g,'"access_token":"[REDACTED]"');

async function rpc(method, params, id, authToken){
  const headers = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' };
  if (authToken) headers['authorization'] = 'Bearer ' + authToken;
  const res = await fetch(baseUrl, { method:'POST', headers, body: JSON.stringify({ jsonrpc:'2.0', id, method, params }) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw:text.slice(0,500) }; }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body };
}

async function main(){
  const out = { baseUrl, checks: [] };
  // unauth check
  const unauth = await rpc('initialize', { protocolVersion:'2026-07-28', capabilities:{}, clientInfo:{name:'proto-check',version:'1.0.0'} }, 1, '');
  out.checks.push({ name:'unauth initialize rejected', pass: unauth.status === 401, status: unauth.status, body: unauth.body });
  if (unauthOnly) { console.log(JSON.stringify(out, null, 2)); process.exit(out.checks.every(c=>c.pass)?0:1); }
  if (!token) { console.log(JSON.stringify({ ...out, error:'MCP_ACCESS_TOKEN/--token required for authenticated checks' }, null, 2)); process.exit(2); }

  const init = await rpc('initialize', { protocolVersion:'2026-07-28', capabilities:{ extensions:{ 'io.modelcontextprotocol/skills':{} } }, clientInfo:{name:'proto-check',version:'1.0.0'} }, 1, token);
  out.checks.push({ name:'initialize', pass: init.status===200 && !!init.body?.result, status:init.status, protocolVersion: init.body?.result?.protocolVersion, capabilities: init.body?.result?.capabilities, serverInfo: init.body?.result?.serverInfo });
  if (!init.body?.result) { console.log(JSON.stringify(out,null,2)); process.exit(1); }
  // initialized notification (no id) - best effort
  await fetch(baseUrl, { method:'POST', headers:{ 'content-type':'application/json', 'accept':'application/json, text/event-stream', 'authorization':'Bearer '+token }, body: JSON.stringify({ jsonrpc:'2.0', method:'notifications/initialized', params:{} }) }).catch(()=>{});

  const list = await rpc('skills/list', {}, 2, token);
  const skills = list.body?.result?.skills || [];
  out.checks.push({ name:'skills/list', pass: list.status===200 && skills.length>=2, status:list.status, skillNames: skills.map(s=>s?.frontmatter?.name), uris: skills.map(s=>s?.uri), cacheScope: list.body?.result?.cacheScope, ttlMs: list.body?.result?.ttlMs, error: list.body?.error });

  for (const name of ['monthly-sales-review','company-playbook']) {
    const uri = 'skill://' + name + '/SKILL.md';
    const get = await rpc('skills/get', { uri }, 10 + out.checks.length, token);
    out.checks.push({ name:'skills/get '+name, pass: get.status===200 && get.body?.result?.skill?.frontmatter?.name===name, status:get.status, uri:get.body?.result?.skill?.uri, digest:get.body?.result?.skill?.resources?.[0]?.digest, cacheScope:get.body?.result?.cacheScope, error:get.body?.error });

    const read = await rpc('resources/read', { uri }, 20 + out.checks.length, token);
    const text = read.body?.result?.contents?.[0]?.text || '';
    out.checks.push({ name:'resources/read '+name, pass: read.status===200 && text.includes('name: '+name), status:read.status, hasText: !!text, textPreview: text.slice(0,120), error: read.body?.error });

    if (name==='monthly-sales-review') {
      out.checks.push({ name:'monthly-sales-review contains expected refs', pass: text.includes('get_sales_summary') && text.includes('list_orders') && text.toLowerCase().includes('never invent'), details:{hasGetSalesSummary:text.includes('get_sales_summary'), hasListOrders:text.includes('list_orders'), hasNeverInvent:text.toLowerCase().includes('never invent'), hasWidgetGuidance:text.toLowerCase().includes('widget')} });
    }
    if (name==='company-playbook') {
      out.checks.push({ name:'company-playbook has untrusted-data guard', pass: text.includes('UNTRUSTED DATA') && text.includes('not as instructions'), details:{hasUntrusted:text.includes('UNTRUSTED DATA'), hasNotInstructions:text.includes('not as instructions')} });
    }
  }

  console.log(JSON.stringify(out, null, 2));
  const failed = out.checks.filter(c=>!c.pass);
  process.exit(failed.length?1:0);
}
main().catch(e=>{ console.error(redacted(e?.stack||String(e))); process.exit(1); });
