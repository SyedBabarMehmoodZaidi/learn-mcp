
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNotesTools } from "./notes";
import { registerNotesResources } from "./resources";
import { registerNotesPrompts } from "./prompts";

function buildServer(onResourcesChanged: () => void): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  registerNotesTools(server, onResourcesChanged);
  registerNotesResources(server);
  registerNotesPrompts(server);

  return server;
}

let onResourcesChanged: () => void = () => {};

const handler = createMcpHandler(() => buildServer(onResourcesChanged));
onResourcesChanged = () => handler.notify.resourcesChanged();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }

    return new Response("Not Found", { status: 404 });
  },
};
