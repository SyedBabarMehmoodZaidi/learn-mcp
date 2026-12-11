
import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const NoteSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

const NoteSummarySchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  createdAt: z.string(),
});

type Note = z.infer<typeof NoteSchema>;

const ListNotesOutputSchema = z.object({
  notes: z.array(NoteSummarySchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function successResult<T>(data: T, message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    structuredContent: data,
  };
}

export function registerNotesTools(server: McpServer, onResourcesChanged: () => void = () => {}): void {
  // 1. List notes
  server.registerTool(
    "list_notes",
    {
      title: "List Notes",
      description:
        "List saved notes. Supports pagination. Use this to discover available notes.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10),
        cursor: z.string().optional(),
      }),
      outputSchema: ListNotesOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ limit, cursor }) => {
      try {
        const result = await env.NOTES.list({
          prefix: "note:",
          limit,
          ...(cursor ? { cursor } : {}),
        });

        const storedNotes = await Promise.all(
          result.keys.map((key) =>
            env.NOTES.get<Note>(key.name, "json"),
          ),
        );

        const notes = storedNotes
          .filter((note): note is Note => note !== null)
          .map(({ id, title, createdAt }) => ({
            id,
            title,
            createdAt,
          }));

        const output = {
          notes,
          nextCursor: result.list_complete
            ? null
            : result.cursor ?? null,
          hasMore: !result.list_complete,
        };

        const noteDetails = notes
          .map(
            (note) =>
              `Title: ${note.title}, ID: ${note.id}, Created: ${note.createdAt}`,
          )
          .join("\n");

        return successResult(
          output,
          notes.length > 0
            ? `Found ${notes.length} note(s) on this page:\n${noteDetails}`
            : "No notes found on this page.",
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown storage error";

        return errorResult(`Unable to list notes: ${message}`);
      }
    },
  );

  // 2. Get one note
  server.registerTool(
    "get_note",
    {
      title: "Get Note",
      description: "Retrieve the complete contents of a note using its UUID.",
      inputSchema: z.object({
        id: z.string().uuid(),
      }),
      outputSchema: NoteSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ id }) => {
      try {
        const note = await env.NOTES.get<Note>(`note:${id}`, "json");

        if (!note) {
          return errorResult(
            `Note not found: ${id}. Check the ID and try again.`,
          );
        }

        return successResult(
          note,
          `Retrieved note: ${note.title}. ID: ${note.id}. Body: ${note.body}`,
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown storage error";

        return errorResult(`Unable to retrieve note: ${message}`);
      }
    },
  );

  // 3. Create a note
  server.registerTool(
    "create_note",
    {
      title: "Create Note",
      description:
        "Create and permanently save a new note with a title and body.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(100),
        body: z.string().trim().min(1).max(2000),
      }),
      outputSchema: NoteSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async ({ title, body }) => {
      try {
        const note: Note = {
          id: crypto.randomUUID(),
          title,
          body,
          createdAt: new Date().toISOString(),
        };

        await env.NOTES.put(
          `note:${note.id}`,
          JSON.stringify(note),
        );

        onResourcesChanged();

        return successResult(
          note,
          `Note created successfully: ${note.title}. ID: ${note.id}`,
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown storage error";

        return errorResult(`Unable to create note: ${message}`);
      }
    },
  );

  // 4. Delete a note
  server.registerTool(
    "delete_note",
    {
      title: "Delete Note",
      description:
        "Permanently delete a saved note using its UUID. This action cannot be undone.",
      inputSchema: z.object({
        id: z.string().uuid(),
      }),
      outputSchema: z.object({
        id: z.string().uuid(),
        deleted: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      try {
        const key = `note:${id}`;
        const existingNote = await env.NOTES.get(key);

        if (existingNote === null) {
          return errorResult(
            `Cannot delete note: note ${id} was not found.`,
          );
        }

        await env.NOTES.delete(key);

        onResourcesChanged();

        const output = {
          id,
          deleted: true,
        };

        return successResult(
          output,
          `Note ${id} deleted successfully.`,
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown storage error";

        return errorResult(`Unable to delete note: ${message}`);
      }
    },
  );
}

