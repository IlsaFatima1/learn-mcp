import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The pinned Miniflare build does not yet know tomorrow's compatibility
      // date; tests run on the newest date it supports. The Worker itself
      // keeps today's date in wrangler.jsonc.
      miniflare: { compatibilityDate: "2026-11-27" },
    }),
  ],
});
