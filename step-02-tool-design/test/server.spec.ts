
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

const createdIds = new Set<string>();

interface RpcResponse {
  result?: {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    message?: string;
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<RpcResponse> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  expect(response.ok).toBe(true);

  const body = await response.text();
  const dataLine = body
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"));

  return JSON.parse(
    dataLine ? dataLine.slice(5).trim() : body,
  ) as RpcResponse;
}

async function createTestNote(title: string, body: string) {
  const response = await callTool("create_note", { title, body });
  expect(response.result?.isError).not.toBe(true);

  const note = response.result?.structuredContent as
    | { id: string; title: string; body: string }
    | undefined;

  expect(note?.id).toBeDefined();
  createdIds.add(note!.id);

  return note!;
}

afterEach(async () => {
  await Promise.all(
    [...createdIds].map((id) => env.NOTES.delete(`note:${id}`)),
  );
  createdIds.clear();
});

describe("Notes MCP tools", () => {
  it("creates a note", async () => {
    const note = await createTestNote("Test title", "Test body");

    expect(note.title).toBe("Test title");
    expect(note.body).toBe("Test body");
  });

  it("retrieves an existing note", async () => {
    const created = await createTestNote("Get test", "Get body");

    const response = await callTool("get_note", {
      id: created.id,
    });

    expect(response.result?.structuredContent).toMatchObject({
      id: created.id,
      title: "Get test",
      body: "Get body",
    });
  });

  it("lists notes with pagination information", async () => {
    const response = await callTool("list_notes", { limit: 10 });

    expect(response.result?.isError).not.toBe(true);

    const output = response.result?.structuredContent;

    expect(output).toBeDefined();
    expect(Array.isArray(output?.notes)).toBe(true);
    expect(output).toHaveProperty("nextCursor");
    expect(output).toHaveProperty("hasMore");
  });

  it("deletes an existing note", async () => {
    const note = await createTestNote("Delete test", "Delete body");

    const deleted = await callTool("delete_note", {
      id: note.id,
    });

    expect(deleted.result?.structuredContent).toMatchObject({
      id: note.id,
      deleted: true,
    });

    const retrieved = await callTool("get_note", {
      id: note.id,
    });

    expect(retrieved.result?.isError).toBe(true);
  });

  it("returns a useful error for a missing note", async () => {
    const missingId = crypto.randomUUID();

    const response = await callTool("get_note", {
      id: missingId,
    });

    expect(response.result?.isError).toBe(true);
  });

  it("rejects invalid create input", async () => {
    const response = await callTool("create_note", {
      title: "",
      body: "",
    });

    expect(
      response.error !== undefined || response.result?.isError === true,
    ).toBe(true);
  });

  it("handles 20 concurrent note creations", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        createTestNote(`Concurrent ${index}`, `Body ${index}`),
      ),
    );

    const ids = results.map((note) => note.id);

    expect(new Set(ids).size).toBe(20);
  });
});
