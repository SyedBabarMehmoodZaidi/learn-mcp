import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, resolveBaseURL, type AuthInstance } from "./auth";
import { registerCompanyTools } from "./company";
import { registerRetrievalTools } from "./retrieval";
import { registerDraftTools } from "./drafts";
import {
  handleOrderImportQueue,
  registerImportTools,
  type OrderImportQueueMessage,
} from "./imports";
import {
  createTenantSkillsExtension,
  registerCompanyPlaybookTool,
} from "./skills";
export { UserState } from "./user-state";
import {
  handleAcceptInvitationPage,
  handleConsentPage,
  handleLoginPage,
  handleSelectOrganizationPage,
} from "./pages";
import {
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  registerSalesTools,
  SALES_CHART_URI,
} from "./sales";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./widgets-generated";
import {
  getMembership,
  hasAdminRole,
  isAllowedDbBinding,
  listOrganizationMembers,
  resolveTenantContext,
  type TenantContext,
  type TenantTier,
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
  auth: AuthInstance;
  baseURL: string;
} {
  const extra = authInfo?.extra ?? {};
  const userId = extra.userId;
  const organizationId = extra.organizationId;
  const role = extra.role;
  const tier = extra.tier;
  const dbBinding = extra.dbBinding;
  const env = extra.env as Env | undefined;
  const auth = extra.auth as AuthInstance | undefined;
  const baseURL = extra.baseURL;

  if (
    typeof userId !== "string" ||
    !userId ||
    typeof organizationId !== "string" ||
    !organizationId ||
    typeof role !== "string" ||
    !role ||
    (tier !== "shared" && tier !== "enterprise") ||
    typeof dbBinding !== "string" ||
    !isAllowedDbBinding(dbBinding) ||
    !env ||
    !auth ||
    typeof baseURL !== "string" ||
    !baseURL
  ) {
    throw new Error("Invalid authenticated tenant context");
  }

  return {
    context: {
      userId,
      orgId: organizationId,
      organizationId,
      role,
      tier: tier as TenantTier,
      dbBinding,
    },
    env,
    auth,
    baseURL,
  };
}

function buildServer(
  env: Env,
  auth: AuthInstance,
  baseURL: string,
  context: TenantContext,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-12",
    version: "0.1.0",
  });

  registerSalesTools(server, env, context);
  registerCompanyTools(server, env, auth, baseURL, context);
  registerRetrievalTools(server, env, context);
  registerDraftTools(server, env, context);
  registerImportTools(server, env, context);
  registerCompanyPlaybookTool(server, env, context);
  createTenantSkillsExtension(env, context).attach(server);

  const strictCsp = {
    connectDomains: [] as string[],
    resourceDomains: [] as string[],
    baseUriDomains: [] as string[],
  };

  registerAppResource(
    server,
    "Orders Table",
    ORDERS_TABLE_URI,
    {
      description: "Self-contained React widget for paginated Stockroom orders.",
      _meta: { ui: { csp: strictCsp } },
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
          _meta: { ui: { csp: strictCsp } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Sales Chart",
    SALES_CHART_URI,
    {
      description: "Self-contained React widget for Stockroom sales summary charts.",
      _meta: { ui: { csp: strictCsp } },
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
          _meta: { ui: { csp: strictCsp } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Order Form",
    ORDER_FORM_URI,
    {
      description: "Self-contained React widget for entering new Stockroom orders.",
      _meta: { ui: { csp: strictCsp } },
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
          _meta: { ui: { csp: strictCsp } },
        },
      ],
    }),
  );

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
        context.orgId,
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

      const members = await listOrganizationMembers(env.AUTH_DB, context.orgId);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                organizationId: context.orgId,
                members,
              },
              null,
              2,
            ),
          },
        ],
        structuredContent: {
          organizationId: context.orgId,
          members,
        },
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler((mcpContext) => {
  const { context, env, auth, baseURL } = getAuthenticatedRequestContext(
    mcpContext.authInfo,
  );
  return buildServer(env, auth, baseURL, context);
});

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

    if (
      url.pathname === "/" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return new Response(null, {
        status: 302,
        headers: { Location: new URL("/login", url.origin).toString() },
      });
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

    if (url.pathname === "/accept-invitation") {
      return handleAcceptInvitationPage(request, env, auth);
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

        // Resolve full { userId, orgId, role, tier, dbBinding } once per request from D1.
        let tenantContext;
        try {
          tenantContext = await resolveTenantContext(
            env.AUTH_DB,
            userId,
            organizationId,
          );
        } catch (err) {
          return withPublicCors(
            new Response((err as Error).message, { status: 403 }),
          );
        }
        if (!tenantContext) {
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
            userId: tenantContext.userId,
            organizationId: tenantContext.orgId,
            role: tenantContext.role,
            tier: tenantContext.tier,
            dbBinding: tenantContext.dbBinding,
            env,
            auth,
            baseURL,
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

  async queue(
    batch: MessageBatch<OrderImportQueueMessage>,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    await handleOrderImportQueue(batch, env);
  },
};
