import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "./auth";
import {
  forTenant,
  sanitizePostgresErrorMessage,
  type PostgresEnv,
} from "./db";
import {
  getMembership,
  getUserOrganizations,
  hasAdminRole,
  removeOrganizationMember,
  tenantKey,
  type TenantContext,
} from "./tenant";

import { enforceWriteRateLimit, type UserStateEnv } from "./user-state";

export type CompanyEnv = PostgresEnv &
  UserStateEnv & {
    AUTH_DB: D1Database;
    SETTINGS_KV: KVNamespace;
  };

export type CompanySettings = {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  source: "cache" | "database" | "default";
};

const DEFAULT_SETTINGS = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 10000,
};

const CurrencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (e.g. USD, PKR).");

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function successResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

async function requireLiveAdmin(
  db: D1Database,
  context: TenantContext,
  actionDescription: string,
): Promise<boolean> {
  const live = await getMembership(db, context.userId, context.orgId);
  if (!live || !hasAdminRole(live.role)) {
    throw new Error(
      `Forbidden (403): Admin access required to ${actionDescription}.`,
    );
  }
  return true;
}

export async function loadCompanySettings(
  env: CompanyEnv,
  context: TenantContext,
): Promise<CompanySettings> {
  const cacheKey = tenantKey(context, "settings");
  const cached = await env.SETTINGS_KV.get<{
    currency: string;
    fiscalYearStartMonth: number;
    salesThreshold: number;
  }>(cacheKey, "json");

  if (
    cached &&
    typeof cached.currency === "string" &&
    typeof cached.fiscalYearStartMonth === "number" &&
    typeof cached.salesThreshold === "number"
  ) {
    return {
      orgId: context.orgId,
      currency: cached.currency,
      fiscalYearStartMonth: cached.fiscalYearStartMonth,
      salesThreshold: cached.salesThreshold,
      source: "cache",
    };
  }

  const dbRow = await forTenant(env, context, async (client) => {
    const res = await client.query<{
      currency: string;
      fiscal_year_start_month: number;
      sales_threshold: string;
    }>(
      `SELECT currency, fiscal_year_start_month, sales_threshold::text
       FROM company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [context.orgId],
    );
    return res.rows[0] ?? null;
  });

  const resolved = dbRow
    ? {
        currency: dbRow.currency,
        fiscalYearStartMonth: dbRow.fiscal_year_start_month,
        salesThreshold: Number(dbRow.sales_threshold),
        source: "database" as const,
      }
    : {
        ...DEFAULT_SETTINGS,
        source: "default" as const,
      };

  await env.SETTINGS_KV.put(
    cacheKey,
    JSON.stringify({
      currency: resolved.currency,
      fiscalYearStartMonth: resolved.fiscalYearStartMonth,
      salesThreshold: resolved.salesThreshold,
    }),
    { expirationTtl: 300 },
  );

  return {
    orgId: context.orgId,
    ...resolved,
  };
}

export function registerCompanyTools(
  server: McpServer,
  env: CompanyEnv,
  auth: AuthInstance,
  baseURL: string,
  context: TenantContext,
): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List every company you belong to and identify the active company for this token. To work in a different company, reconnect the MCP client and select it during sign-in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        activeOrgId: z.string(),
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string(),
            role: z.string(),
            isActive: z.boolean(),
          }),
        ),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      const orgs = await getUserOrganizations(env.AUTH_DB, context.userId);
      const payload = {
        activeOrgId: context.orgId,
        companies: orgs.map((org) => ({
          orgId: org.organizationId,
          name: org.name,
          slug: org.slug,
          role: org.role,
          isActive: org.organizationId === context.orgId,
        })),
        note: "This token is scoped to one company for its entire lifetime. Reconnect your MCP client to choose a different company.",
      };
      return successResult(JSON.stringify(payload, null, 2), payload);
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Retrieve currency, fiscal year start month, and sales threshold for your currently authorized company (cached per company in KV).",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.number(),
        source: z.enum(["cache", "database", "default"]),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      try {
        const settings = await loadCompanySettings(env, context);
        return successResult(JSON.stringify(settings, null, 2), settings);
      } catch (err) {
        return errorResult(
          `Unable to load company settings: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Update currency, fiscal year start month, or sales threshold for your currently authorized company and clear its KV cache. Admin access required.",
      inputSchema: z.object({
        currency: CurrencySchema.optional(),
        fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
        salesThreshold: z.number().min(0).max(100000000).optional(),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.number(),
        cacheInvalidated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      try {
        await requireLiveAdmin(env.AUTH_DB, context, "update company settings");
      } catch (err) {
        return errorResult((err as Error).message);
      }

      if (
        currency === undefined &&
        fiscalYearStartMonth === undefined &&
        salesThreshold === undefined
      ) {
        return errorResult(
          "Provide at least one field to update: currency, fiscalYearStartMonth, or salesThreshold.",
        );
      }

      try {
        const updated = await forTenant(env, context, async (client) => {
          const currentRes = await client.query<{
            currency: string;
            fiscal_year_start_month: number;
            sales_threshold: string;
          }>(
            `SELECT currency, fiscal_year_start_month, sales_threshold::text
             FROM company_settings
             WHERE org_id = $1
             LIMIT 1`,
            [context.orgId],
          );
          const current = currentRes.rows[0];
          const nextCurrency =
            currency ?? current?.currency ?? DEFAULT_SETTINGS.currency;
          const nextMonth =
            fiscalYearStartMonth ??
            current?.fiscal_year_start_month ??
            DEFAULT_SETTINGS.fiscalYearStartMonth;
          const nextThreshold =
            salesThreshold ??
            (current ? Number(current.sales_threshold) : DEFAULT_SETTINGS.salesThreshold);

          await client.query(
            `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (org_id) DO UPDATE SET
               currency = EXCLUDED.currency,
               fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
               sales_threshold = EXCLUDED.sales_threshold,
               updated_at = NOW()`,
            [context.orgId, nextCurrency, nextMonth, nextThreshold],
          );

          return {
            orgId: context.orgId,
            currency: nextCurrency,
            fiscalYearStartMonth: nextMonth,
            salesThreshold: nextThreshold,
          };
        });

        await env.SETTINGS_KV.delete(tenantKey(context, "settings"));

        const payload = { ...updated, cacheInvalidated: true };
        return successResult(JSON.stringify(payload, null, 2), payload);
      } catch (err) {
        return errorResult(
          `Unable to update company settings: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Create an organization invitation for your currently authorized company using Better Auth's adapter. Admin access required. No email is sent; share the accept URL with the invitee.",
      inputSchema: z.object({
        email: z.string().trim().email("Provide a valid email address."),
        role: z.enum(["member", "admin"]).optional().default("member"),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: z.enum(["member", "admin"]),
        status: z.string(),
        expiresAt: z.string(),
        acceptUrl: z.string(),
        emailSent: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async ({ email, role }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      try {
        await requireLiveAdmin(env.AUTH_DB, context, "invite members");
      } catch (err) {
        return errorResult((err as Error).message);
      }

      const normalizedEmail = email.toLowerCase();
      const targetRole = role ?? "member";
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      try {
        // Better Auth's HTTP plugin endpoint requires a browser session cookie;
        // inside an OAuth MCP tool call, write through the server-side adapter.
        const authContext = await auth.$context;
        const created = await authContext.adapter.create<
          Record<string, unknown>,
          { id: string; status: string }
        >({
          model: "invitation",
          data: {
            organizationId: context.orgId,
            email: normalizedEmail,
            role: targetRole,
            status: "pending",
            expiresAt,
            createdAt: new Date(),
            inviterId: context.userId,
          },
        });

        const payload = {
          invitationId: created.id,
          email: normalizedEmail,
          role: targetRole,
          status: created.status ?? "pending",
          expiresAt: expiresAt.toISOString(),
          acceptUrl: `${baseURL}/accept-invitation?id=${encodeURIComponent(created.id)}`,
          emailSent: false,
        };
        return successResult(JSON.stringify(payload, null, 2), payload);
      } catch (err) {
        return errorResult(
          `Unable to create invitation: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Remove a member from your currently authorized company. Admin access required. Removed members lose access on their very next MCP request.",
      inputSchema: z.object({
        memberUserId: z
          .string()
          .trim()
          .min(1, "Provide the target member's user ID from list_company_members."),
      }),
      outputSchema: z.object({
        removed: z.boolean(),
        memberUserId: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: true,
      },
    },
    async ({ memberUserId }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      try {
        await requireLiveAdmin(env.AUTH_DB, context, "remove members");
      } catch (err) {
        return errorResult((err as Error).message);
      }

      const result = await removeOrganizationMember(
        env.AUTH_DB,
        context.orgId,
        memberUserId,
      );
      if (!result.removed) {
        if (result.reason === "last_admin") {
          return errorResult(
            "Cannot remove the last remaining admin of this company.",
          );
        }
        // Uniform message whether the user does not exist or belongs to another company.
        return errorResult("Member not found.");
      }

      const payload = { removed: true, memberUserId };
      return successResult(JSON.stringify(payload, null, 2), payload);
    },
  );
}
