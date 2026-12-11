import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

async function callGreet(name: string): Promise<string> {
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
      params: {
        name: "greet",
        arguments: { name },
      },
    }),
  });

  expect(response.ok).toBe(true);
  return response.text();
}

describe("stateless MCP server", () => {
  it("handles 20 concurrent greet calls without mixing names", async () => {
    const replies = await Promise.all(names.map(callGreet));

    replies.forEach((reply, index) => {
      expect(reply).toContain(`Hello, ${names[index]}!`);

      names
        .filter((name) => name !== names[index])
        .forEach((otherName) => {
          expect(reply).not.toContain(`Hello, ${otherName}!`);
        });
    });
  });
});
