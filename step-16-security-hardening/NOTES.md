# Step 16 notes

- Live `/mcp` endpoint: not deployed in this session. Use
  `https://learn-mcp-step-16.<your-subdomain>.workers.dev/mcp` after
  `npm run deploy` and set the three Worker secrets (below).
- Worker: `learn-mcp-step-16` (configured in `wrangler.jsonc`; not deployed here)
- Secrets needed (names only, values never printed):
  `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` (32+ bytes), `BETTER_AUTH_URL`,
  `MCP_RESOURCE_URL`

## What Step 16 adds

- `SECURITY.md`: threat model, ranked risks (R1-R17), each fix and the test
  that proves it, tenant-isolation summary, secret rotation, confirmation
  policy and residual risks.
- `src/security.ts`: tool scopes (`mcp:read` / `mcp:write`), a second token
  guard (issuer, audience, expiry), a redacted D1 audit log, untrusted-output
  marking and injection scanning, Origin validation and security headers.
- `src/confirmations.ts`: sealed approvals with the SDK request-state codec
  (HMAC-SHA256, `CONFIRMATION_SECRET`, 5-minute TTL, bound to company, user,
  tool, argument hash and OAuth client), form-mode elicitation, and the
  two-call `confirmation_token` fallback.
- `src/index.ts`: every tool goes through one audited wrapper (scope check,
  read rate limit, audit row, untrusted marking); `remove_member`,
  `add_policy_document` and `approve_report` now require confirmation;
  `/mcp` validates Origin; all responses get security headers; the token
  claims are re-checked after the SDK's JWKS verification.
- `src/tenant.ts`: the tenant context carries token scopes.
- `src/user-state.ts`: a separate 120/min per-user read limit next to the
  20/min write limit.
- `src/auth.ts`: `mcp:write` is advertised, and localhost origins are trusted
  only when the app itself runs on localhost.
- `.dev.vars.example`, `vitest.config.ts`: `CONFIRMATION_SECRET` and
  `AUDIT_RETENTION_DAYS` placeholders; test-only values locally.

## Tests (executed locally)

- `test/step16-security.spec.ts`: 23 passed (token claims, scopes, sealed
  confirmations incl. expired/changed/tampered/cross-company, elicitation
  accept/decline/wrong text, injection marking, input validation, Origin,
  headers, audit rows, secret hygiene).

See the final report / commit message for the full-suite result.

## Remaining limitations

- No deployment in this session, so no live `/mcp` URL, no screenshots.
- The base is Step 14's server plus Step 16 hardening: Step 15's Events work
  was not copied because this session must not read `step-15-events/`. Event
  payloads therefore need the same "authority at run time" review when Events
  are merged into this step.
- Audit rows are stored in D1; the audit log is best effort and retained for
  90 days.
- Widget XSS protection is React text rendering, reviewed manually; there is
  no DOM test in this step.
