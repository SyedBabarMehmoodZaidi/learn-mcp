import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantNoteKey, tenantNotePrefix, type TenantContext } from "./tenant";

type Note = {
  id: string;
  title: string;
  body: string;
  createdAt: string;
};

type NotesEnv = {
  NOTES: KVNamespace;
};

const UuidSchema = z.string().uuid();

export function registerNotesResources(
  server: McpServer,
  env: NotesEnv,
  context: Pick<TenantContext, "organizationId" | "userId">,
): void {
  const prefix = tenantNotePrefix(context);

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const result = await env.NOTES.list({
        prefix,
        limit: 1000,
      });

      const storedNotes = await Promise.all(
        result.keys.map((key) => env.NOTES.get<Note>(key.name, "json")),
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
      description: "Read one of your saved notes.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const parsedId = UuidSchema.safeParse(String(variables.id ?? ""));
      if (!parsedId.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid note ID: ${String(variables.id ?? "")}`,
        );
      }

      const id = parsedId.data;
      const note = await env.NOTES.get<Note>(
        tenantNoteKey(context, id),
        "json",
      );

      if (!note) {
        throw new ResourceNotFoundError(uri.href, `Note not found: ${id}`);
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
