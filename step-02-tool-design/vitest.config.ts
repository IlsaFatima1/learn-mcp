import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The pinned Miniflare build does not yet know the deployment date;
      // tests run on the newest date it supports, with a local-only KV
      // namespace so tests need no real account ID.
      miniflare: {
        compatibilityDate: "2026-11-27",
        kvNamespaces: ["NOTES"],
      },
    }),
  ],
});
