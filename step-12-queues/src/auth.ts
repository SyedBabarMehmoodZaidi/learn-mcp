import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { getMembership, getUserOrganizations } from "./tenant";

export type AuthEnv = Pick<
  Env,
  "AUTH_DB" | "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL"
>;

export function resolveBaseURL(
  env: Partial<Pick<Env, "BETTER_AUTH_URL">>,
  request?: Request,
): string {
  const configured = env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  if (request) {
    return new URL(request.url).origin;
  }
  throw new Error("BETTER_AUTH_URL is not configured.");
}

export function requireAuthSecret(
  env: Partial<Pick<Env, "BETTER_AUTH_SECRET">>,
): string {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not configured.");
  }
  return secret;
}

export function createAuth(env: AuthEnv, request?: Request) {
  const baseURL = resolveBaseURL(env, request);
  const secret = requireAuthSecret(env);

  return betterAuth({
    database: env.AUTH_DB,
    baseURL,
    secret,

    emailAndPassword: {
      enabled: true,
    },

    databaseHooks: {
      user: {
        create: {
          after: async (user, ctx) => {
            const existingMemberships = await getUserOrganizations(
              env.AUTH_DB,
              user.id,
            );
            if (existingMemberships.length > 0) {
              return;
            }

            const orgName = user.name?.trim()
              ? `${user.name.trim()}'s Company`
              : "Personal Company";
            const slug = `company-${crypto.randomUUID().slice(0, 12)}`;
            const adapter = ctx?.context?.adapter;

            if (adapter) {
              const createdOrg = await adapter.create<{ id: string }>({
                model: "organization",
                data: {
                  name: orgName,
                  slug,
                  createdAt: new Date(),
                },
              });

              await adapter.create({
                model: "member",
                data: {
                  organizationId: createdOrg.id,
                  userId: user.id,
                  role: "admin",
                  createdAt: new Date(),
                },
              });

              const nowIso = new Date().toISOString();
              await env.AUTH_DB.prepare(
                `INSERT INTO tenants (org_id, tier, db_binding, created_at, updated_at)
                 VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
              )
                .bind(createdOrg.id, nowIso, nowIso)
                .run();
              return;
            }

            // Fallback when user creation occurs outside an endpoint context.
            const organizationId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            const nowIso = new Date().toISOString();

            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                `INSERT INTO organization (id, name, slug, createdAt)
                 VALUES (?, ?, ?, ?)`,
              ).bind(organizationId, orgName, slug, nowIso),
              env.AUTH_DB.prepare(
                `INSERT INTO member (id, organizationId, userId, role, createdAt)
                 VALUES (?, ?, ?, ?, ?)`,
              ).bind(memberId, organizationId, user.id, "admin", nowIso),
              env.AUTH_DB.prepare(
                `INSERT INTO tenants (org_id, tier, db_binding, created_at, updated_at)
                 VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
              ).bind(organizationId, nowIso, nowIso),
            ]);
          },
        },
      },

      session: {
        create: {
          before: async (session) => {
            const memberships = await getUserOrganizations(
              env.AUTH_DB,
              session.userId,
            );
            const currentActiveOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null;

            if (currentActiveOrgId) {
              const stillMember = memberships.some(
                (m) => m.organizationId === currentActiveOrgId,
              );
              if (!stillMember) {
                return {
                  data: {
                    ...session,
                    activeOrganizationId: null,
                  },
                };
              }
              return;
            }

            // Auto-select only when the user belongs to exactly one organization;
            // multi-org users must explicitly select their active company.
            if (memberships.length === 1) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: memberships[0].organizationId,
                },
              };
            }
          },
        },
      },
    },

    plugins: [
      jwt(),

      organization({
        allowUserToCreateOrganization: true,
        creatorRole: "admin",

        organizationHooks: {
          afterCreateOrganization: async ({ organization }) => {
            const nowIso = new Date().toISOString();

            await env.AUTH_DB.prepare(
              `INSERT INTO tenants
         (org_id, tier, db_binding, created_at, updated_at)
         VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)
         ON CONFLICT(org_id) DO NOTHING`,
            )
              .bind(organization.id, nowIso, nowIso)
              .run();
          },
        },
      }),

      mcp({
        resource: `${baseURL}/mcp`,
        loginPage: "/login",
        consentPage: "/consent",
        // CIMD cannot safely enforce resolve-once DNS and IP pinning inside Cloudflare Workers,
        // so we rely on Better Auth's Dynamic Client Registration instead.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await getUserOrganizations(
              env.AUTH_DB,
              user.id,
            );
            if (memberships.length === 0) {
              return false;
            }

            const activeOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null;
            const hasValidActiveOrg =
              activeOrgId !== null &&
              memberships.some((m) => m.organizationId === activeOrgId);

            if (memberships.length === 1) {
              return false;
            }

            // Multi-organization users always confirm/select their active company during OAuth.
            if (!isContinuation) {
              return true;
            }

            return !hasValidActiveOrg;
          },
          consentReferenceId: async ({ user, session }) => {
            const memberships = await getUserOrganizations(
              env.AUTH_DB,
              user.id,
            );
            const activeOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null;

            if (
              activeOrgId &&
              memberships.some((m) => m.organizationId === activeOrgId)
            ) {
              return activeOrgId;
            }

            if (memberships.length === 1) {
              return memberships[0].organizationId;
            }

            throw new Error(
              "An active organization selection is required before granting OAuth consent.",
            );
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) {
            return {};
          }

          if (typeof referenceId === "string" && referenceId.length > 0) {
            const membership = await getMembership(
              env.AUTH_DB,
              user.id,
              referenceId,
            );
            if (!membership) {
              throw new Error(
                "User is not a member of the authorized organization.",
              );
            }
            return { org_id: membership.organizationId };
          }

          const memberships = await getUserOrganizations(
            env.AUTH_DB,
            user.id,
          );
          if (memberships.length === 1) {
            return { org_id: memberships[0].organizationId };
          }

          throw new Error(
            "Unable to issue token without a verified organization selection.",
          );
        },
      }),
    ],
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;
