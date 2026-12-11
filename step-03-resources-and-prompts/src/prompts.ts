
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerNotesPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description:
        "Create a concise summary of saved notes, optionally focused on a keyword or topic.",
      argsSchema: {
        tag: z.string().trim().min(1).optional(),
      },
    },
    ({ tag }) => {
      const focus = tag
        ? `Focus on notes related to this tag or topic: "${tag}". Search note titles and bodies for relevant content.`
        : "Summarize all available saved notes.";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Please summarize my saved notes.",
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
