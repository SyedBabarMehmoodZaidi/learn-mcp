import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, resolveBaseURL } from "./auth";
import {
  handleConsentPage,
  handleLoginPage,
  handleSelectOrganizationPage,
} from "./pages";
import { registerNotesTools } from "./notes";
import { registerNotesResources } from "./resources";
import { registerNotesPrompts } from "./prompts";
import {
  getMembership,
  hasAdminRole,
  listOrganizationMembers,
  type TenantContext,
} from "./tenant";

const PUBLIC_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

function withPublicCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(PUBLIC_CORS_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getAuthenticatedRequestContext(authInfo: AuthInfo | undefined): {
  context: TenantContext;
  env: Env;
} {
  const extra = authInfo?.extra ?? {};
  const userId = extra.userId;
  const organizationId = extra.organizationId;
  const role = extra.role;
  const env = extra.env as Env | undefined;

  if (
    typeof userId !== "string" ||
    !userId ||
    typeof organizationId !== "string" ||
    !organizationId ||
    typeof role !== "string" ||
    !role ||
    !env
  ) {
    throw new Error("Invalid authenticated tenant context");
  }

  return {
    context: { userId, organizationId, role },
    env,
  };
}

function buildServer(
  env: Env,
  context: TenantContext,
  onResourcesChanged: () => void,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  registerNotesTools(server, env, context, onResourcesChanged);
  registerNotesResources(server, env, context);
  registerNotesPrompts(server, context);

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List members of your currently authorized company. Admin access required.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string(),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      // Re-verify current membership and role from D1 on every tool execution.
      const liveMembership = await getMembership(
        env.AUTH_DB,
        context.userId,
        context.organizationId,
      );

      if (!liveMembership || !hasAdminRole(liveMembership.role)) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Forbidden (403): Admin access required to list company members.",
            },
          ],
          isError: true,
        };
      }

      const members = await listOrganizationMembers(
        env.AUTH_DB,
        context.organizationId,
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                organizationId: context.organizationId,
                members,
              },
              null,
              2,
            ),
          },
        ],
        structuredContent: {
          organizationId: context.organizationId,
          members,
        },
      };
    },
  );

  return server;
}

let notifyResourcesChanged: () => void = () => {};

const mcpHandler = createMcpHandler((mcpContext) => {
  const { context, env } = getAuthenticatedRequestContext(mcpContext.authInfo);
  return buildServer(env, context, notifyResourcesChanged);
});

notifyResourcesChanged = () => mcpHandler.notify.resourcesChanged();

function shouldApplyPublicCors(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register"
  );
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    const url = new URL(request.url);
    const baseURL = resolveBaseURL(env, request);
    const auth = createAuth(env, request);

    if (
      request.method === "OPTIONS" &&
      (url.pathname === "/mcp" || shouldApplyPublicCors(url.pathname))
    ) {
      return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
    }

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      const response = await auth.handler(request);
      return shouldApplyPublicCors(url.pathname)
        ? withPublicCors(response)
        : response;
    }

    if (url.pathname === "/login") {
      return handleLoginPage(request, env, auth);
    }

    if (url.pathname === "/select-organization") {
      return handleSelectOrganizationPage(request, env, auth);
    }

    if (url.pathname === "/consent") {
      return handleConsentPage(request, env, auth);
    }

    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    const protectedHandler = requireMcpAuth(
      auth,
      async (authenticatedRequest, claims) => {
        const userId = claims.sub;
        if (typeof userId !== "string" || !userId) {
          return withPublicCors(
            new Response("Invalid token subject", { status: 401 }),
          );
        }

        const organizationId = claims.org_id;
        if (typeof organizationId !== "string" || !organizationId) {
          return withPublicCors(
            new Response("Missing verified organization context", {
              status: 403,
            }),
          );
        }

        // Look up live membership and role from D1 on every authenticated request.
        const membership = await getMembership(
          env.AUTH_DB,
          userId,
          organizationId,
        );
        if (!membership) {
          return withPublicCors(
            new Response("Company membership not found", { status: 403 }),
          );
        }

        const token = authenticatedRequest.headers
          .get("Authorization")
          ?.replace(/^Bearer\s+/i, "");
        if (!token) {
          return withPublicCors(
            new Response("Missing bearer token", { status: 401 }),
          );
        }

        const authInfo: AuthInfo = {
          token,
          clientId:
            typeof claims.client_id === "string"
              ? claims.client_id
              : typeof claims.azp === "string"
                ? claims.azp
                : "better-auth",
          scopes:
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter(Boolean)
              : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          resource: new URL(`${baseURL}/mcp`),
          extra: {
            userId,
            organizationId: membership.organizationId,
            role: membership.role,
            env,
          },
        };

        return mcpHandler.fetch(authenticatedRequest, { authInfo });
      },
      {
        resource: `${baseURL}/mcp`,
      },
    );

    const response = await protectedHandler(request);
    return withPublicCors(response);
  },
};
