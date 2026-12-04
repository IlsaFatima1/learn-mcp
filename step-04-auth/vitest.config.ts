import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Force all bindings local: the deployed KV binding has `remote: true`,
      // which must never be used by tests in your Cloudflare account.
      remoteBindings: false,
      // The pinned Miniflare build does not yet know the deployment date.
      miniflare: {
        compatibilityDate: "2026-11-27",
        kvNamespaces: ["NOTES"],
        d1Databases: ["DB"],
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-for-step-04-only-not-production",
          BETTER_AUTH_URL: "http://localhost:8787",
          MCP_RESOURCE_URL: "http://localhost:8787/mcp",
        },
      },
    }),
  ],
});
