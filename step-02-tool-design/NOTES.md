https://learn-mcp-step-02.stockroom-mcp.workers.dev/mcp

> ⚠️ The first line is a **placeholder**. Replace it with the URL printed by `npm run deploy` after you deploy to your own Cloudflare account. No deployment has been performed as part of writing this file.

# Step 02 notes: designing good tools

Stockroom's reps need account notes. This server refactors the Step 01 hello-world tools into four notes tools backed by Workers KV, with tight schemas, structured output, annotations and recoverable errors.

## Prerequisites and one-time Cloudflare setup

- Node.js 24 or later and npm (Wrangler 4 requires at least Node 22.12).
- Step 01 completed and its Worker still deployed (this step deploys alongside it).
- Create the KV namespace once, in your own Cloudflare account:

  ```bash
  npx wrangler kv namespace create NOTES
  ```

  Copy the returned namespace id into `wrangler.jsonc`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`. The binding name must stay `NOTES`. Do not commit a real namespace id from anyone else's account.

## Install and check

```bash
cd step-02-tool-design
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Cloudflare Workers runtime
```

Tests cover: the four tool names, 20 concurrent `create_note` calls with distinct IDs and texts, and a create → get → list → delete cycle ending in a recoverable not-found error. Tests use a local-only KV namespace, so no account id is needed to run them.

`wrangler.jsonc` keeps the newest compatibility date the deployment endpoint accepts (`2026-11-29`). The pinned Miniflare build used by `wrangler dev` and Vitest only knows `2026-11-27`, so the `dev` script and `vitest.config.ts` override the date locally. If `npm run deploy` reports the same future-date error, run `npm run deploy -- --compatibility-date 2026-11-27`.

## Run locally and inspect

```bash
npm run dev         # http://localhost:8787/mcp
```

Open the [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector), select **Streamable HTTP**, connect to `http://localhost:8787/mcp`, then call `create_note` with `{"text":"Called Ali at Karachi Foods; wants a price list on Friday."}`. Copy the returned id and try `get_note`, `list_notes` and `delete_note` with it. Only `POST` is valid on `/mcp`; opening the URL in a browser gives `405 Method not allowed`.

## Deploy and connect clients

```bash
npm run deploy
```

Add the printed `/mcp` URL as a custom connector in claude.ai / Claude Desktop and as a custom MCP server in ChatGPT Plugins (formerly developer mode). Step 02 has no auth, so no sign-in or OAuth flow should appear.

Five prompts that check tool selection:

1. "Write down that I called Ali at Karachi Foods and they want a price list on Friday." → `create_note`
2. "What notes do I have?" → `list_notes`
3. "Show me the note with id `<id>`." → `get_note`
4. "Forget the note `<id>`." → `delete_note`
5. "Read note `<made-up-id>`." → `get_note`, returning the recoverable not-found error that points to `list_notes`.

Save screenshots of the correct tool calls as `claude.png` and `chatgpt.png` in this folder, cropping out anything private.

## Why the tools are designed this way

- **Names say the action**: `list_notes`, `get_note`, `create_note`, `delete_note` — one tool per action, no combined read/write tool.
- **Descriptions are prompts**: each says what it does, when to use it and when to use a sibling tool instead (for example, `get_note` points to `list_notes` when no id is known).
- **Schemas are guardrails**: ids are limited to 1–64 safe characters, note text to 1–1000 characters, and `list_notes.limit` to an integer from 1 to 50 with a default of 20.
- **Structured output**: every success returns `structuredContent` matching its `outputSchema` plus a short text summary for hosts that only read text.
- **Annotations**: `readOnlyHint` on `list_notes` / `get_note`, `destructiveHint` on `delete_note`, and explicit `idempotentHint` / `openWorldHint` values so hosts can choose confirmation prompts safely.
- **Recoverable errors**: not-found results say what to do next ("use list_notes to see valid note ids") instead of throwing.
- **Statelessness**: notes live in Workers KV, not in the Worker's memory, so any copy of the Worker can answer any request. KV is eventually consistent, which is acceptable for notes.

## Bad design vs good design

`src/bad-tool-example.ts` contains a deliberately bad version of a notes tool. It is **not** registered on the server.

| | Bad: `do_stuff` | Good: `create_note` |
| --- | --- | --- |
| Name | `do_stuff` says nothing about the action | `create_note` names exactly one action |
| Description | "Handles notes." — no return value, no disambiguation | Says what is saved, with an example, and which sibling to use instead |
| Schema | One optional `data` string; anything (or nothing) is accepted | Required `text`, 1–1000 characters, described for the model |
| Output | `"ok"` with no id the model can use later | Structured note with `id` and `createdAt`, plus a text summary |
| Annotations | None, so the host must assume the worst | Explicit read/write, destructive and idempotence hints |
| Errors | No not-found or validation guidance | "Use list_notes to see valid note ids" |

The model chooses tools from their names, descriptions and schemas alone. A vague, permissive tool gets called for the wrong intents and returns nothing the model can use; a precise, well-annotated tool makes the right call obvious and gives the model an ID for the follow-up call.

## Files

- `src/index.ts` — the four notes tools and the stateless handler.
- `src/bad-tool-example.ts` — the deliberately bad comparison tool (not registered).
- `test/stateless.spec.ts` — Workers-runtime checks.
- `wrangler.jsonc` — Worker name, compatibility date and `NOTES` KV binding.
- `tsconfig.json`, `worker-configuration.d.ts`, `vitest.config.ts`, `test/tsconfig.json` — TypeScript and test configuration copied from Step 01 and adapted for KV.
- `.dev.vars.example` — placeholder; this step needs no secrets.

## Troubleshooting

- **`REPLACE_WITH_KV_NAMESPACE_ID` at deploy time:** create the namespace and paste the real id into `wrangler.jsonc`.
- **`405 Method not allowed`:** use `POST`, not `GET`, and select Streamable HTTP in the Inspector.
- **Expired-token or OAuth prompts:** Step 02 has no auth. Remove and re-add the connector so the client drops any stale credential cached under an old connector name.
- **Future compatibility date error:** add `--compatibility-date 2026-11-27` to the deploy command as described above.
