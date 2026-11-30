https://learn-mcp-step-03.<your-cloudflare-account>.workers.dev/mcp

> ⚠️ The first line is a **placeholder**. Replace it with the URL printed by `npm run deploy` after you deploy to your own Cloudflare account. No deployment has been performed as part of writing this file.

# Step 03 notes: resources and prompts

The Step 02 notes server now exposes each note three ways: through the four notes tools, as a `note://{id}` resource, and through a user-picked `summarize_notes` prompt. Notes still live in Workers KV.

## Install, check and test

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Cloudflare Workers runtime
npx wrangler deploy --dry-run   # local bundle only (no deploy)
```

Tests cover: the four tools and their stateless behaviour, the `note://{id}` template, `resources/list`, `resources/read` with the exact note text, an error for an unknown resource URI, a `resources/list_changed` notification to a listening client, `prompts/list`, and `prompts/get` both with and without the `tag` argument.

**Test storage is isolated.** The production KV binding in `wrangler.jsonc` has `"remote": true`. `vitest.config.ts` sets `remoteBindings: false` and provides a local-only `NOTES` namespace, so no test ever reads or writes the deployed namespace. A local compatibility-date override is also used because the pinned Miniflare build does not yet know the deployment date; deployed config keeps `2026-11-29`. If `npm run deploy` reports a future-date error, run `npm run deploy -- --compatibility-date 2026-11-27`.

## Run locally and connect clients

```bash
npm run dev         # http://localhost:8787/mcp
```

In the [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector), select **Streamable HTTP** and connect to `http://localhost:8787/mcp`. Use the **Resources** and **Resource Templates** tabs to find `note://{id}`, and the **Prompts** tab to run `summarize_notes`. `/mcp` accepts `POST` only; opening it in a browser gives `405 Method not allowed`.

After deploying, add the printed `/mcp` URL as a custom connector in claude.ai / Claude Desktop and as a custom MCP server in ChatGPT Plugins (formerly developer mode). Attach a note as a resource and run the prompt; save screenshots as `claude.png` and `chatgpt.png`, cropping out anything private. If a client does not show resources or prompts yet, verify them in the MCP Inspector and record that in this file — client support for these primitives varies.

## Why notifications need an open listen stream

`create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`. Under MCP 2026-07-28 there is no unsolicited server-to-client notification channel: a change event is delivered only to clients that opened a `subscriptions/listen` stream with `resourcesListChanged: true` on this same handler instance. The notification is isolate-local and is a no-op when nobody is listening, so there is nothing to break for ordinary clients. That is fine here: the resource list is derived from KV on every `resources/list`, so a client that reconnects or refreshes always sees the current notes.

## Tool, resource or prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note` | Tool | Has a side effect; the model decides when to save a note. |
| `delete_note` | Tool | Has a destructive side effect and needs a confirmation hint. |
| `list_notes`, `get_note` | Tool | Useful to the model while answering; it picks when to call them. |
| `note://{id}` | Resource + template | A stable address for a note that the **host or user** chooses to attach; reading it has no side effects. A template covers many ids. |
| `summarize_notes` | Prompt | A ready-made message template that the **user** selects, with an optional `tag` argument. |

Nothing needs to move yet. If clients in your fleet ignore prompts entirely, the pattern is to keep the template as a skill served over MCP (step 10) and let the model load it when relevant; the notes themselves stay as resources and the mutations stay as tools.

## Why MCP prompts are rarely used today

Prompts are still in the spec and are not deprecated, but few servers ship them. They surface as slash commands or menu items, so the user has to discover and choose them, and client surfaces differ. A **skill served over MCP** (step 10) is now the usual way to ship a reusable procedure: the **user selects a prompt**, while a **skill is selected by the model** from its description and loaded on demand with `resources/read`. Because the model chooses when a skill is relevant, it works more consistently across clients that do not render prompt menus, and its `skill://` resource is portable in the same way this step's `note://` resource is.

## Files

- `src/index.ts` — the four tools, the note resource template, the prompt, and the module-level handler with notification publishing.
- `test/stateless.spec.ts` — tool, resource, prompt and notification tests.
- `vitest.config.ts` — Workers test setup with local-only KV.
- `wrangler.jsonc` — Worker `learn-mcp-step-03`, compatibility date, `NOTES` KV binding.
- `tsconfig.json`, `worker-configuration.d.ts`, `test/tsconfig.json`, `.dev.vars.example` — configuration copied from Step 02. This step needs no secrets.

## Troubleshooting

- **No resources or prompts in a client:** check the MCP Inspector first; client support and menus vary.
- **`405 Method not allowed`:** use `POST`, not `GET`.
- **No `list_changed` notification:** open a `subscriptions/listen` stream first; events are isolate-local and ephemeral.
