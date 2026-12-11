
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately bad tool design for comparison.
 *
 * Problems:
 * - Vague tool name.
 * - Unclear description.
 * - Generic action and data fields.
 * - No precise validation for the expected input.
 * - The AI client cannot easily understand which action to choose.
 *
 * This tool must never be registered in the production MCP server.
 */
export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "manage_stuff",
    {
      title: "Manage Stuff",
      description: "Does various things with data.",
      inputSchema: z.object({
        action: z.string(),
        data: z.any(),
      }),
    },
    async ({ action, data }) => {
      return {
        content: [
          {
            type: "text",
            text: `Action: ${action}. Data received: ${JSON.stringify(data)}`,
          },
        ],
      };
    },
  );
}
