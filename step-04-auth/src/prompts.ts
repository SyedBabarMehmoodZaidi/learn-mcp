import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

export function registerNotesPrompts(
  server: McpServer,
  context?: Pick<TenantContext, "organizationId" | "userId">,
): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description:
        "Create a concise summary of your saved notes in your active company, optionally focused on a keyword or topic.",
      argsSchema: z.object({
        tag: z.string().trim().min(1).optional(),
      }),
    },
    ({ tag }) => {
      const focus = tag
        ? `Focus on notes related to this tag or topic: "${tag}". Search note titles and bodies for relevant content.`
        : "Summarize all available saved notes.";

      const scopeLine = context
        ? `Scope: Only include your personal notes inside your active company (${context.organizationId}).`
        : "Scope: Only include notes accessible to your authenticated account.";

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Please summarize my saved notes.",
                scopeLine,
                focus,
                "",
                "Instructions:",
                "1. Use the list_notes tool to discover available notes.",
                "2. Use get_note or the available note resources to read relevant note contents.",
                "3. Identify the main ideas and important details.",
                "4. Combine related information and avoid repetition.",
                "5. Present a clear, concise summary with useful headings.",
                "6. If no relevant notes exist, explain that clearly.",
                "",
                "Important: The tag argument is a search keyword or topic. Notes do not have a separate stored tag field.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
