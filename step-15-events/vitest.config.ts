import { defineConfig } from "vitest/config";
import dotenv from "dotenv";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Load .dev.vars for test environment
dotenv.config({ path: ".dev.vars" });

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        resourcePersistencePath: join(tmpdir(), "learn-mcp-step-15-vitest", String(process.pid)),
        compatibilityDate: "2026-11-27",
        d1Databases: ["DB"],
        kvNamespaces: ["SETTINGS_KV"],
        durableObjects: { USER_STATE: "UserState" },
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-for-step-04-only-not-production",
          BETTER_AUTH_URL: "http://localhost:8787",
          MCP_RESOURCE_URL: "http://localhost:8787/mcp",
          EMBEDDINGS_PROVIDER: "test",
        },
      },
    }),
  ],
  test: {
    exclude: ["tests/integration/**", "node_modules/**", "dist/**", ".wrangler/**"],
  },
});