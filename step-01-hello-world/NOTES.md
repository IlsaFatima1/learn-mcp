https://learn-mcp-step-01.stockroom-mcp.workers.dev/mcp

> ⚠️ The first line is a **placeholder**. Replace it with the real URL printed by `npm run deploy` after you deploy to your own Cloudflare account. No deployment has been performed as part of writing this file.

# Step 01 notes: run, test and deploy

A minimal remote MCP server on Cloudflare Workers. It serves `/mcp` over Streamable HTTP with Cloudflare's stateless `createMcpHandler` and MCP SDK v2. Tools: `greet` (required `name`) and `get_time` (optional IANA `timezone`).

## Prerequisites

- Node.js 24 or later and npm (Wrangler 4 requires at least Node 22.12).
- A Cloudflare account for deployment (`npx wrangler login`).
- Run every command from this folder, not from the repo root.

## Install and check

```bash
cd step-01-hello-world
npm install
npm run typecheck   # wrangler types && tsc (type-check only; Wrangler bundles the code)
npm test            # Vitest in the Cloudflare Workers runtime
```

`npm test` runs two checks:

1. `tools/list` returns `greet` and `get_time`, and `get_time` reports a time for `UTC`.
2. Twenty concurrent `tools/call` requests to `greet`, each with a different name, are sent through the real Worker `fetch` handler; each reply must contain only its own name.

The Worker keeps today's compatibility date in `wrangler.jsonc`. The pinned Miniflare build used by Vitest only knows dates up to 2026-11-27, so `vitest.config.ts` overrides the date **for tests only**; this does not change the deployed Worker. Update that override when you move to a newer Wrangler/Miniflare.

## Run locally and inspect

```bash
npm run dev         # http://localhost:8787/mcp
```

The `dev` script passes `--compatibility-date 2026-11-27` as a **local-only workaround**: the pinned Wrangler/Miniflare build does not yet recognise 2026-11-30, while `wrangler.jsonc` correctly keeps today's date for deployment. Remove the flag from the script once your Wrangler version supports that date. If `npm run deploy` reports the same error, run `npm run deploy -- --compatibility-date 2026-11-27`.

Open the [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector) (`npx @modelcontextprotocol/inspector`), choose **Streamable HTTP**, enter `http://localhost:8787/mcp` and connect. List the tools and call `greet` with `{"name": "Ada"}` and `get_time` with `{"timezone": "Europe/London"}`. Bad input (empty name, unknown time zone) is rejected by the tool's schema with a clear message.

## Deploy

```bash
npx wrangler login  # once, to your own Cloudflare account
npm run deploy
```

Copy the printed URL, append `/mcp` if Wrangler did not print the full path, and paste it as the first line of this file. Deployment creates a public endpoint — do it only in your own bootcamp Cloudflare account.

## Connect a client

- **claude.ai / Claude Desktop:** add a custom MCP connector with the live `/mcp` URL. Test prompt: *"Greet Ada for me."* The model should call `greet`.
- **ChatGPT:** add a custom MCP server (ChatGPT Plugins, formerly developer mode) with the same URL. Test prompt: *"What time is it in Tokyo? Use your tool."* The model should call `get_time`.

Save screenshots of the tool calls as `claude.png` and `chatgpt.png` in this folder, with anything private cropped out.

## Why the server is stateless

`mcpHandler` is created once when the Worker module loads. For every request it calls the `createServer()` factory, which builds a new `McpServer`, registers both tools and answers that one request. The MCP 2026-07-28 spec removed protocol sessions and the `Mcp-Session-Id` header, so no conversation state lives in the Worker's memory: any isolate can answer any request, just like an ordinary web service behind a load balancer. If the `McpServer` were created once at module level instead, concurrent requests would share one server instance: tool registrations and any per-request context could leak between callers, and the 20-concurrent-call test could return another caller's name. Anything that truly needs to persist between calls belongs in KV, D1, Neon or a Durable Object — none are needed in Step 01.

## Files

- `src/index.ts` — server factory, the two tools, and the module-level handler.
- `test/stateless.spec.ts` — the Workers-runtime Vitest checks.
- `vitest.config.ts`, `test/tsconfig.json` — Vitest configuration for Workers.
- `wrangler.jsonc` — Worker name, entry point and compatibility date.
- `tsconfig.json`, `worker-configuration.d.ts` — TypeScript 7 type-check setup (generated types are refreshed by `wrangler types`).
- `.dev.vars.example` — placeholder; Step 01 has no secrets.

## Troubleshooting

- **`MCP error -32602` on `greet`:** `name` must be a non-empty string of at most 100 characters.
- **`MCP error -32602` on `get_time`:** the time zone must be a valid IANA name such as `UTC`, `Europe/London` or `Asia/Tokyo`.
- **Client cannot connect:** check the URL ends in `/mcp`, that the Worker is deployed, and that the client allows custom connectors.
- **Wrangler complains about Node:** install Node 24 (the bootcamp prerequisite) and retry.
