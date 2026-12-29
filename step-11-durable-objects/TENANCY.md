# Step 07 — Multi-Tenancy Architecture Decision Record (`TENANCY.md`)

## 1. Isolation Models Compared

| Dimension | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical (`org_id` + `FORCE ROW LEVEL SECURITY` + `NOBYPASSRLS`) | Namespace-separated schemas inside one DB | Physical/database boundary (separate DB & Hyperdrive pool) |
| **Cost** | Lowest (single Hyperdrive pool & Neon branch) | Moderate (one DB, growing catalog overhead) | Highest (separate DB/branch + Hyperdrive config per enterprise tenant) |
| **Migrations** | Once per shared database | Repeated `N` times across every schema | Run across the configured `DATABASE_URL` (`shared`) and `ENTERPRISE_DATABASE_URL` (`enterprise`) env targets via `npm run db:migrate:all` (does not dynamically query D1 `tenants`) |
| **Noisy Neighbours** | Shared compute/connections (mitigated with limits) | Shared compute/connections | Best isolation for heavy/regulated workloads |
| **Backups & Compliance** | Whole-DB backups; harder per-tenant restore | Schema dump/restore | Straightforward per-tenant backup, restore, and offboarding |

## 2. Decision

Stockroom uses a **hybrid multi-tenant architecture**:

- **Default (`shared` tier):** Shared PostgreSQL tables with composite `(org_id, ...)` keys, `FORCE ROW LEVEL SECURITY`, a `NOBYPASSRLS` connector role (`stockroom_app`), and transaction-local `set_config('app.tenant_id', $1, true)` via `forTenant()`.
- **Enterprise (`enterprise` tier):** Dedicated Neon database/branch fronted by its own statically declared Cloudflare Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`), running the exact same numbered migrations (`db/migrations/0001–0006`).

Tools never know which tier a company uses and never accept `org_id`, `user_id`, `tier`, or `db_binding` as input.

## 3. Multi-Tenant Routing & Static Binding Allowlist

- **D1 tenant registry:** `migrations/0002_tenants.sql` defines `tenants(org_id, tier, db_binding, created_at, updated_at)`.
- **Explicit allowlist:** `src/tenant.ts` defines `ALLOWED_DB_BINDINGS = Set(["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"])`.
- **Safe static dispatch:** `resolveHyperdriveBinding()` in `src/db.ts` uses an explicit `switch` over declared Worker bindings—never dynamic `env[bindingName]` lookup—so a tampered registry row cannot access secrets or unrelated bindings.
- **Per-request resolution:** `resolveTenantContext(env.AUTH_DB, userId, orgId)` runs once per `/mcp` request after `requireMcpAuth`, re-checking live `member` existence and current role on every call so removed members or demoted admins lose access immediately.

## 4. Tenant-Scoped Helpers & Async Envelope

Defined in `src/tenant.ts`:
- `tenantKey(ctx, ...parts)` → `org:<orgId>:<part1>:...` (used for `SETTINGS_KV` cache key `org:<orgId>:settings`; rejects delimiter injection).
- `tenantObjectName(ctx, ...parts)` → `org:<orgId>:user:<userId>[:...]`.
- `TenantEnvelope` → `{ orgId, userId, requestId }` for future Queues, Workflows, Tasks, and Events. Handlers must re-check live membership/role in D1 before acting.

## 5. Invitations & No-Email Limitation

Better Auth's organization HTTP endpoints require a signed-in browser session cookie rather than a connector OAuth bearer token. Therefore:
- `invite_member` (admin only) writes directly through Better Auth's server-side adapter (`authContext.adapter.create({ model: "invitation", ... })`) scoped to the caller's verified `orgId`, returning an `acceptUrl` (`/accept-invitation?id=<id>`).
- **No email is sent.** The admin shares `acceptUrl` with the invitee directly.
- `/accept-invitation` requires a signed-in user whose **verified** email matches the invitation email (case-insensitive) before creating the `member` row and marking the invitation `accepted`.
- `remove_member` (admin only) deletes the member row from D1 (refusing to remove the last remaining admin and returning a uniform `"Member not found."` error for missing or cross-tenant users).

## 6. Cloudflare & Neon Deployment - Completed

The Step 07 resources have been created and the Worker is deployed.

- **Worker:** `learn-mcp-step-07`
- **Live URL:** https://learn-mcp-step-07.babar-learn-mcp.workers.dev
- **D1:** `learn-mcp-step-07-auth` - `0207b321-02bc-4cfc-9e40-82a3b6457511`
- **D1 migrations:** `0001_init.sql` and `0002_tenants.sql` verified in remote migration history.
- **KV:** `learn-mcp-step-07-settings` - `6b67c628ebc44a62b213403af1804900`
- **Shared Hyperdrive:** `learn-mcp-step-07-shared` - `c3b064f9d96a432589414c63252ed58b`
- **Enterprise Hyperdrive:** `learn-mcp-step-07-enterprise` - `126ce56a18cf449faf51ebca566c6a7d`
- **Neon branches:** `step-07` and `step-07-enterprise`; PostgreSQL migrations `0001-0006` applied to both configured database targets.
- **Production secrets:** `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` configured securely during deployment; secret values are not stored in this repository.
- **OAuth discovery:** HTTP 200.
- **Unauthenticated POST /mcp:** HTTP 401, as expected.

Query caching is disabled on both Hyperdrive configurations.

## 7. Test Coverage Summary

- **Local / static tests (`test/tenancy/isolation.spec.ts` + `test/server.spec.ts`):**
  - `tenantKey`, `tenantObjectName`, `createTenantEnvelope`, and delimiter-injection rejection.
  - Static Hyperdrive binding allowlist (`resolveHyperdriveBinding` / `forTenant`).
  - D1 `tenants` registry routing (`shared` & `enterprise`, failing closed when a registry entry is missing).
  - `0006_company_settings.sql` FORCE RLS + `REVOKE TRUNCATE` audit.
  - Input schema audit ensuring no tool accepts `org_id`, `organizationId`, `user_id`, `userId`, `tier`, or `db_binding`.
  - KV cache isolation (`org:<orgA>:settings` vs `org:<orgB>:settings`), `list_my_companies`, uniform `"Member not found."` error.
  - `invite_member` adapter write, wrong-email & unverified-email acceptance rejection, admin-only checks, immediate access revocation after `remove_member`, and last-admin protection.
- **Tests requiring real Neon Postgres (`DATABASE_URL` + `HYPERDRIVE_LOCAL_URL`):**
  - `test/tenancy/isolation.spec.ts` → `blocks cross-tenant reads even when WHERE org_id is omitted under stockroom_app` (gated cleanly with `describe.runIf(hasRealPostgres())`).
  - `test/server.spec.ts` → real Postgres RLS/migration/tool suites.
