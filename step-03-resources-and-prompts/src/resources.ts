
import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceTemplate,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";

type Note = {
  id: string;
  title: string;
  body: string;
  createdAt: string;
};

export function registerNotesResources(server: McpServer): void {
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const result = await env.NOTES.list({
        prefix: "note:",
        limit: 1000,
      });

      const storedNotes = await Promise.all(
        result.keys.map((key) =>
          env.NOTES.get<Note>(key.name, "json"),
        ),
      );

      const resources = storedNotes
        .filter((note): note is Note => note !== null)
        .map((note) => ({
          uri: `note://${note.id}`,
          name: note.title,
          description: `Note created ${note.createdAt}`,
          mimeType: "text/plain",
        }));

      return { resources };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      description: "Read the complete contents of a saved note.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = String(variables.id);
      const note = await env.NOTES.get<Note>(`note:${id}`, "json");

      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note not found: ${id}`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `# ${note.title}\n\n${note.body}`,
          },
        ],
      };
    },
  );
}
