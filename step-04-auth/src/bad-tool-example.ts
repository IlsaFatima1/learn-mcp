import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately BAD example for the Step 02 comparison. This file is NOT
 * imported by index.ts and its tool is never registered on the real server.
 * Do not copy this style into production tools.
 */
export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    "do_stuff",
    {
      description: "Handles notes.",
      inputSchema: z.object({ data: z.string().optional() }),
    },
    async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }),
  );
}
