import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Local-only dummy strings satisfy Miniflare Hyperdrive emulation for unit tests; no real DB is contacted.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_DEDICATED_A ??=
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Force all bindings local: the deployed KV binding has `remote: true`,
      // which must never be used by tests in your Cloudflare account.
      remoteBindings: false,
      // The pinned Miniflare build does not yet know the deployment date.
      miniflare: {
        // Fresh local persistence per test run so repeated runs cannot inherit
        // Durable Object drafts or rate-limit counters from an earlier run.
        resourcePersistencePath: join(tmpdir(), "learn-mcp-step-16-vitest", String(process.pid)),
        compatibilityDate: "2026-11-27",
        d1Databases: ["DB"],
        kvNamespaces: ["SETTINGS_KV"],
        durableObjects: { USER_STATE: "UserState" },
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-for-step-04-only-not-production",
          // HMAC key for sealed confirmation state (32+ chars, test-only).
          CONFIRMATION_SECRET: "test-confirmation-secret-32-bytes-minimum-not-production",
          BETTER_AUTH_URL: "http://localhost:8787",
          MCP_RESOURCE_URL: "http://localhost:8787/mcp",
          EMBEDDINGS_PROVIDER: "test",
        },
      },
    }),
  ],
  test: {
    exclude: ["tests/integration/**", "node_modules/**", "dist/**", ".wrangler/**"],
    // workerd pool workers intermittently fail to terminate when several test
    // files share the pool ("[vitest-pool]: Timeout terminating cloudflare-pool
    // worker"), which surfaces as unrelated KV/DO timeouts. Run files one at a
    // time so every file gets a clean worker lifecycle; coverage is unchanged.
    fileParallelism: false,
  },
});
