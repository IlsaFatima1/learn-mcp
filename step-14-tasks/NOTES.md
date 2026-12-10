# Step 14 notes

- Live `/mcp` endpoint: `https://learn-mcp-step-14.stockroom-mcp.workers.dev/mcp`
- Worker: `learn-mcp-step-14`, deployed version `e010ff6e-a07d-409b-85e8-64b902bf5b7c`
- Secrets present on the Worker: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `MCP_RESOURCE_URL` (names only; values never read or printed)
- Workflow: `learn-mcp-step-14-sales-report` (binding `SALES_REPORT_WORKFLOW`)
- Queues: `learn-mcp-step-14-order-imports` (`74cebac9bea84b719648b05b8f9492c9`), DLQ `learn-mcp-step-14-order-imports-dlq` (`6551cf08b13b4a63a6e5b3b1d2af22a6`)
- KV: `learn-mcp-step-14-kv` (`f8819f7a5aa34b60b9819ed25db4321c`)
- Neon project: `learn-mcp-step-14` (`restless-bonus-32000513`), root branch `main` (`br-silent-cell-bdmey1hv`), endpoint `ep-icy-glade-bdrg43r9`
- Hyperdrive: `step-14-hyperdrive` (`234da139500748518c019c25d6e3c320`)

## What Step 14 adds

- `tasks/get`, `tasks/update` and `tasks/cancel` served by the Worker at the JSON-RPC layer, because the installed MCP SDK (`@modelcontextprotocol/server` 2.4.0) ships the Tasks wire types but no typed task runtime.
- Task id = Workflow instance id = report id, so any stateless Worker instance can answer from the durable Workflow.
- Status mapping: running/queued -> `working`; waiting on `report:await-confirmation` or `report:await-approval` -> `input_required`; published -> `completed` (with the report result); errored -> `failed`; terminated/refused -> `cancelled`.
- Real progress comes from Workflow steps (count step `pages` + finished page steps), never an invented percentage.
- Cancellation terminates the Workflow and refuses the report, so it cannot publish later. Owner or company admin only.
- Multi-year ranges (`end_year > year`) wait for `report-confirm`; `tasks/update` verifies the same company and initiating user, and D1 membership is re-resolved on every request. Removed users get "Task not found." (no existence leak). Other clients keep using `start_sales_report`, `get_report_status`, `approve_report`.
- `TaskStatus` widget (`ui://widgets/task-status.html`) shows task id, status, stage, progress, input requests, totals or failure reason.

## Client support (from the official matrix, checked 2026-12-09)

The client support matrix's Tasks column is empty for every listed client, including Claude (web/Desktop/Code), ChatGPT and MCP Inspector. The Step 14 README notes Anthropic's 2026-11-24 announcement that Tasks is generally available in Claude and Claude Code for Pro, Max and Ultra plans, still rolling out to Team/Enterprise. Until a client declares the extension, the Step 13 fallback tools remain the supported path. No client was live-verified in this session.

## Migrations

Inherited from Step 13: `0001`-`0015` (the Step 13 branch history ends with `0013` + `0015` recorded; `0014` is superseded by `0015`). The Step 14 Neon branch must be created and migrated before deployment.

## Tests (executed locally)

- Full suite: 18 files / 249 tests -> 244 passed, 5 failed with the known 5s workerd/DO timeout flake; rerunning the 2 affected files gave 24/24 passed.
- Task-specific: `test/step14-tasks.spec.ts` -> 18/18 passed.
- Report + stateless + tasks: 41/41 passed.
- `npx tsc --noEmit`: passed.
- Widget build: passed (`taskStatusHtml`).

These are unit/state-model/local-workerd tests, not real Cloudflare Workflow or Claude/ChatGPT E2E.

## Screenshots

- `claude.png`: pending (client UI, user must capture)
- `chatgpt.png`: pending (client UI, user must capture)

## Remaining limitations

- No live Tasks-capable client was verified.
- Task creation is returned as `CreateTaskResult` only when the client declares the Tasks capability and the tool is `start_sales_report`.
- No remote deployment, Neon branch, Hyperdrive, queue or secrets were created in this session.
