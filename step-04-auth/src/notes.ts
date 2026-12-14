import { McpServer } from "@modelcontextprotocol/server";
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

export function registerNotesTools(
  server: McpServer,
  env: NotesEnv,
  context: Pick<TenantContext, "organizationId" | "userId">,
  onResourcesChanged: () => void = () => {},
): void {
  const prefix = tenantNotePrefix(context);

  // 1. List notes belonging to this authenticated user and organization.
  server.registerTool(
    "list_notes",
    {
      title: "List Notes",
      description: "List your saved notes with pagination.",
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
          prefix,
          limit,
          ...(cursor ? { cursor } : {}),
        });

        const storedNotes = await Promise.all(
          result.keys.map((key) => env.NOTES.get<Note>(key.name, "json")),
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
          nextCursor: result.list_complete ? null : result.cursor ?? null,
          hasMore: !result.list_complete,
        };

        const details = notes
          .map(
            (note) =>
              `Title: ${note.title}, ID: ${note.id}, Created: ${note.createdAt}`,
          )
          .join("\n");

        return successResult(
          output,
          notes.length
            ? `Found ${notes.length} note(s):\n${details}`
            : "No notes found on this page.",
        );
      } catch {
        return errorResult("Unable to list notes.");
      }
    },
  );

  // 2. Get a note only if it belongs to this tenant.
  server.registerTool(
    "get_note",
    {
      title: "Get Note",
      description: "Retrieve one of your notes using its UUID.",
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
        const note = await env.NOTES.get<Note>(
          tenantNoteKey(context, id),
          "json",
        );

        if (!note) {
          return errorResult(`Note not found: ${id}`);
        }

        return successResult(
          note,
          `Retrieved note: ${note.title}. Body: ${note.body}`,
        );
      } catch {
        return errorResult("Unable to retrieve note.");
      }
    },
  );

  // 3. Create a note in this tenant's namespace.
  server.registerTool(
    "create_note",
    {
      title: "Create Note",
      description: "Create and save a note in your account.",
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

        await env.NOTES.put(tenantNoteKey(context, note.id), JSON.stringify(note));

        onResourcesChanged();

        return successResult(note, `Note created: ${note.title}`);
      } catch {
        return errorResult("Unable to create note.");
      }
    },
  );

  // 4. Delete only a note belonging to this tenant.
  server.registerTool(
    "delete_note",
    {
      title: "Delete Note",
      description: "Permanently delete one of your notes.",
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
        const key = tenantNoteKey(context, id);
        const existing = await env.NOTES.get(key);

        if (existing === null) {
          return errorResult(`Note not found: ${id}`);
        }

        await env.NOTES.delete(key);
        onResourcesChanged();

        return successResult(
          { id, deleted: true },
          `Note ${id} deleted successfully.`,
        );
      } catch {
        return errorResult("Unable to delete note.");
      }
    },
  );
}
