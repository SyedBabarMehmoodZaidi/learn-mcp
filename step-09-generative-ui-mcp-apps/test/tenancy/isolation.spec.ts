import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveHyperdriveBinding, forTenant, withPgClient } from "../../src/db";
import type { MigrationFile } from "../../src/sales-migrations";
import { runSqlMigrations } from "../../src/sales-migrations";
import {
  acceptInvitationForVerifiedUser,
  createTenantEnvelope,
  getTenantRegistryEntry,
  isAllowedDbBinding,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";

const BASE_URL = "https://example.com";

type TestEnv = Env & {
  TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>;
  SALES_MIGRATIONS: MigrationFile[];
  COMPANY_SOURCE: string;
  DATABASE_URL?: string;
  APP_DATABASE_URL?: string;
};

interface RpcResponse {
  result?: {
    [key: string]: unknown;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    message?: string;
  };
}

function getTestEnv(): TestEnv {
  return env as TestEnv;
}

function hasRealPostgres(): boolean {
  const ownerUrl = getTestEnv().DATABASE_URL?.trim() ?? "";
  const appUrl = getTestEnv().APP_DATABASE_URL?.trim() ?? "";
  return (
    ownerUrl.length > 0 &&
    appUrl.length > 0 &&
    !ownerUrl.includes("OWNER_USER:PASSWORD@HOST") &&
    !appUrl.includes("stockroom_app:PASSWORD@HOST")
  );
}

function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error("Expected Set-Cookie header");
  }
  const match = setCookieHeader.match(
    /(?:__Secure-)?better-auth\.session_token=[^;]+/,
  );
  if (!match) {
    throw new Error(`Session cookie not found in: ${setCookieHeader}`);
  }
  return match[0];
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

async function signUpUser(name: string, email: string, password = "Password1234!") {
  const res = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, email, password }),
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as { user: { id: string } };
  const cookie = extractSessionCookie(res.headers.get("set-cookie"));
  return { userId: data.user.id, cookie };
}

async function registerClient(name: string) {
  const redirectUri = "http://127.0.0.1:4321/callback";
  const res = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { client_id: string };
  return { clientId: data.client_id, redirectUri };
}

async function obtainToken(
  cookie: string,
  clientId: string,
  redirectUri: string,
  selectOrgId?: string,
) {
  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  let nextUrl: string | null = authorizeUrl.toString();
  let code: string | null = null;

  for (let i = 0; i < 6 && nextUrl; i += 1) {
    const parsed = new URL(nextUrl, BASE_URL);
    if (parsed.origin === "http://127.0.0.1:4321") {
      code = parsed.searchParams.get("code");
      break;
    }
    const res = await SELF.fetch(parsed.toString(), {
      method: "GET",
      headers: { cookie },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      nextUrl = res.headers.get("location");
      continue;
    }
    if (parsed.pathname === "/select-organization") {
      expect(selectOrgId).toBeDefined();
      const setActiveRes = await SELF.fetch(
        `${BASE_URL}/api/auth/organization/set-active`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            origin: BASE_URL,
            cookie,
          },
          body: JSON.stringify({ organizationId: selectOrgId }),
        },
      );
      expect(setActiveRes.status).toBe(200);
      const contRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/continue`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          origin: BASE_URL,
          cookie,
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: parsed.search.slice(1),
        }),
      });
      expect(contRes.status).toBe(200);
      nextUrl = ((await contRes.json()) as { url?: string }).url ?? null;
      continue;
    }
    if (parsed.pathname === "/consent") {
      const consentRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          origin: BASE_URL,
          cookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: parsed.search.slice(1) }),
      });
      expect(consentRes.status).toBe(200);
      nextUrl = ((await consentRes.json()) as { url?: string }).url ?? null;
      continue;
    }
    throw new Error(`Unexpected OAuth step: ${parsed.pathname} (${res.status})`);
  }

  expect(code).toBeTruthy();
  const tokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: clientId,
      resource: `${BASE_URL}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

async function provisionUser(label: string) {
  const unique = crypto.randomUUID().slice(0, 8);
  const email = `${label}-${unique}@example.com`;
  const { userId, cookie } = await signUpUser(`${label} User`, email);
  const member = await env.AUTH_DB.prepare(
    `SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1`,
  )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();
  expect(member).toBeTruthy();
  const { clientId, redirectUri } = await registerClient(`Tenancy-${label}`);
  const token = await obtainToken(cookie, clientId, redirectUri);
  return {
    userId,
    email,
    cookie,
    orgId: member!.organizationId,
    role: member!.role,
    token,
  };
}

async function callMcp(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await SELF.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
  const raw = dataLine ? dataLine.slice(5).trim() : text;
  let body: RpcResponse = {};
  if (raw) {
    try {
      body = JSON.parse(raw) as RpcResponse;
    } catch {
      body = { error: { code: res.status, message: raw } };
    }
  }
  return {
    status: res.status,
    body,
  };
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  return callMcp(token, "tools/call", { name, arguments: args });
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

describe("Tenant helpers, static DB allowlist, and registry routing", () => {
  it("builds tenant-scoped KV keys, DO names, and TenantEnvelope while rejecting delimiter injection", () => {
    const ctx = { orgId: "org-123", userId: "user-456" };
    expect(tenantKey(ctx, "settings")).toBe("org:org-123:settings");
    expect(tenantKey(ctx, "cache", "orders")).toBe("org:org-123:cache:orders");
    expect(tenantObjectName(ctx)).toBe("org:org-123:user:user-456");
    expect(tenantObjectName(ctx, "draft")).toBe("org:org-123:user:user-456:draft");

    const envlp = createTenantEnvelope(ctx, "req-1");
    expect(envlp).toEqual({ orgId: "org-123", userId: "user-456", requestId: "req-1" });

    expect(() => tenantKey({ orgId: "org:evil" }, "settings")).toThrow();
    expect(() => tenantKey(ctx, "settings:other")).toThrow();
    expect(() => tenantObjectName({ orgId: "org-1", userId: "u/2" })).toThrow();
    expect(() => createTenantEnvelope(ctx, "  ")).toThrow();
  });

  it("enforces the static Hyperdrive binding allowlist and never accepts arbitrary binding names", async () => {
    expect(isAllowedDbBinding("HYPERDRIVE")).toBe(true);
    expect(isAllowedDbBinding("HYPERDRIVE_ENTERPRISE")).toBe(true);
    expect(isAllowedDbBinding("AUTH_DB")).toBe(false);
    expect(isAllowedDbBinding("BETTER_AUTH_SECRET")).toBe(false);

    const mockEnv = {
      HYPERDRIVE: { connectionString: "postgresql://shared/db" } as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://ent/db" } as Hyperdrive,
    };

    expect(resolveHyperdriveBinding(mockEnv, "HYPERDRIVE")?.connectionString).toBe(
      "postgresql://shared/db",
    );
    expect(
      resolveHyperdriveBinding(mockEnv, "HYPERDRIVE_ENTERPRISE")?.connectionString,
    ).toBe("postgresql://ent/db");
    expect(() => resolveHyperdriveBinding(mockEnv, "BETTER_AUTH_SECRET")).toThrow(
      "Disallowed database binding",
    );

    await expect(
      forTenant(
        mockEnv,
        { organizationId: "org-1", dbBinding: "AUTH_DB" as "HYPERDRIVE" },
        async () => "nope",
      ),
    ).rejects.toThrow("Disallowed database binding");
  });

  it("fails closed when a tenant registry entry is missing and routes registered shared/enterprise tenants", async () => {
    const shared = await provisionUser("rt-shared");
    const ent = await provisionUser("rt-ent");

    // Newly signed-up personal org is explicitly registered as shared / HYPERDRIVE
    expect(await getTenantRegistryEntry(env.AUTH_DB, shared.orgId)).toEqual({
      orgId: shared.orgId,
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    });

    // Missing registry entry must fail closed (never silently route to shared)
    await expect(
      getTenantRegistryEntry(env.AUTH_DB, "org-unregistered-missing"),
    ).rejects.toThrow("Missing tenant registry entry");

    await env.AUTH_DB.prepare(`DELETE FROM tenants WHERE org_id = ?`)
      .bind(shared.orgId)
      .run();

    await expect(
      resolveTenantContext(env.AUTH_DB, shared.userId, shared.orgId),
    ).rejects.toThrow("Missing tenant registry entry");

    const missingMcpRes = await callMcp(shared.token, "tools/list");
    expect(missingMcpRes.status).toBe(403);

    const nowIso = new Date().toISOString();
    await env.AUTH_DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, db_binding, created_at, updated_at)
       VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)`,
    )
      .bind(ent.orgId, nowIso, nowIso)
      .run();

    const entCtx = await resolveTenantContext(env.AUTH_DB, ent.userId, ent.orgId);
    expect(entCtx?.tier).toBe("enterprise");
    expect(entCtx?.dbBinding).toBe("HYPERDRIVE_ENTERPRISE");
    expect(entCtx?.orgId).toBe(ent.orgId);

    // Non-member lookup always returns null
    expect(await resolveTenantContext(env.AUTH_DB, shared.userId, ent.orgId)).toBeNull();
  });

  it("verifies 0006_company_settings.sql enforces FORCE RLS and revokes TRUNCATE", () => {
    const file = getTestEnv().SALES_MIGRATIONS.find(
      (m) => m.name === "0006_company_settings.sql",
    );
    expect(file).toBeDefined();
    expect(file!.sql).toContain("ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY");
    expect(file!.sql).toContain("ALTER TABLE company_settings FORCE ROW LEVEL SECURITY");
    expect(file!.sql).toContain("REVOKE TRUNCATE ON company_settings");
    expect(file!.sql).toContain("USING (org_id = current_setting('app.tenant_id', true))");
    expect(file!.sql).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
  });
});

describe("Cross-tenant isolation: company tools, KV cache, invitations, and input schemas", () => {
  it("never exposes org_id, user_id, tier, or db_binding inputs on any MCP tool", async () => {
    const user = await provisionUser("schema-audit");
    const listed = await callMcp(user.token, "tools/list");
    const tools = listed.body.result?.tools as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;

    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "list_my_companies",
        "get_company_settings",
        "update_company_settings",
        "invite_member",
        "remove_member",
        "list_company_members",
      ]),
    );
    expect(toolNames).not.toContain("switch_company");

    const forbidden = ["org_id", "orgId", "organizationId", "user_id", "userId", "tier", "db_binding"];
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const badProp of forbidden) {
        expect(props, `tool ${tool.name} must not accept ${badProp}`).not.toContain(badProp);
      }
    }
  });

  it("isolates KV settings cache keys per company and rejects unauthorized cross-company removal", async () => {
    const companyA = await provisionUser("kv-a");
    const companyB = await provisionUser("kv-b");

    // Populate separate tenant-scoped KV cache entries
    await env.SETTINGS_KV.put(
      tenantKey(companyA, "settings"),
      JSON.stringify({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 50000 }),
    );
    await env.SETTINGS_KV.put(
      tenantKey(companyB, "settings"),
      JSON.stringify({ currency: "EUR", fiscalYearStartMonth: 1, salesThreshold: 25000 }),
    );

    const aRes = await callTool(companyA.token, "get_company_settings");
    const bRes = await callTool(companyB.token, "get_company_settings");
    expect(aRes.body.result?.structuredContent).toMatchObject({
      orgId: companyA.orgId,
      currency: "PKR",
      source: "cache",
    });
    expect(bRes.body.result?.structuredContent).toMatchObject({
      orgId: companyB.orgId,
      currency: "EUR",
      source: "cache",
    });

    // list_my_companies returns only the caller's companies
    const listA = await callTool(companyA.token, "list_my_companies");
    expect(listA.body.result?.structuredContent?.activeOrgId).toBe(companyA.orgId);
    expect(JSON.stringify(listA.body.result?.structuredContent)).not.toContain(companyB.orgId);

    // Uniform "Member not found." whether guessed ID is missing or in another company
    const removeMissing = await callTool(companyA.token, "remove_member", {
      memberUserId: "user-does-not-exist",
    });
    const removeCrossTenant = await callTool(companyA.token, "remove_member", {
      memberUserId: companyB.userId,
    });
    expect(removeMissing.body.result?.isError).toBe(true);
    expect(removeCrossTenant.body.result?.isError).toBe(true);
    expect(
      (removeMissing.body.result?.content as Array<{ text?: string }>)?.[0]?.text,
    ).toBe(
      (removeCrossTenant.body.result?.content as Array<{ text?: string }>)?.[0]?.text,
    );
  });

  it("invites a member via Better Auth adapter, enforces verified-email acceptance, and revokes access on removal", async () => {
    const admin = await provisionUser("inv-admin");
    const invitee = await provisionUser("inv-user");
    const wrongUser = await provisionUser("inv-wrong");

    // Admin invites invitee email with member role
    const inviteRes = await callTool(admin.token, "invite_member", {
      email: invitee.email,
      role: "member",
    });
    expect(inviteRes.body.result?.isError).not.toBe(true);
    const inv = inviteRes.body.result?.structuredContent as {
      invitationId: string;
      emailSent: boolean;
      acceptUrl: string;
    };
    expect(inv.emailSent).toBe(false);
    expect(inv.acceptUrl).toContain(`/accept-invitation?id=${inv.invitationId}`);

    // Wrong email cannot accept
    const wrongAccept = await acceptInvitationForVerifiedUser(
      env.AUTH_DB,
      inv.invitationId,
      wrongUser.userId,
      wrongUser.email,
    );
    expect(wrongAccept.accepted).toBe(false);

    // Unverified email POST is refused on /accept-invitation
    const unverifiedPost = await SELF.fetch(
      `${BASE_URL}/accept-invitation?id=${encodeURIComponent(inv.invitationId)}`,
      {
        method: "POST",
        headers: { cookie: invitee.cookie },
      },
    );
    expect(unverifiedPost.status).toBe(403);

    // Once email is verified, invitee accepts and joins as member
    await env.AUTH_DB.prepare(`UPDATE user SET emailVerified = 1 WHERE id = ?`)
      .bind(invitee.userId)
      .run();

    const accepted = await acceptInvitationForVerifiedUser(
      env.AUTH_DB,
      inv.invitationId,
      invitee.userId,
      invitee.email,
    );
    expect(accepted).toEqual({
      accepted: true,
      organizationId: admin.orgId,
      role: "member",
    });

    // Member token in admin's org cannot call admin-only tools
    const { clientId, redirectUri } = await registerClient("Invitee-OrgA");
    await env.AUTH_DB.prepare(
      `UPDATE session SET activeOrganizationId = ? WHERE userId = ?`,
    )
      .bind(admin.orgId, invitee.userId)
      .run();
    const memberToken = await obtainToken(
      invitee.cookie,
      clientId,
      redirectUri,
      admin.orgId,
    );

    const memberUpdate = await callTool(memberToken, "update_company_settings", {
      currency: "GBP",
    });
    expect(memberUpdate.body.result?.isError).toBe(true);
    const memberInvite = await callTool(memberToken, "invite_member", {
      email: "unauthorized@example.com",
    });
    expect(memberInvite.body.result?.isError).toBe(true);

    // Admin removes member -> member loses access on the very next MCP call
    const removeRes = await callTool(admin.token, "remove_member", {
      memberUserId: invitee.userId,
    });
    expect(removeRes.body.result?.isError).not.toBe(true);

    const afterRemoval = await callMcp(memberToken, "tools/list");
    expect(afterRemoval.status).toBe(403);

    // Cannot remove the last remaining admin
    const lastAdminAttempt = await callTool(admin.token, "remove_member", {
      memberUserId: admin.userId,
    });
    expect(lastAdminAttempt.body.result?.isError).toBe(true);
  });
});

describe.runIf(hasRealPostgres())(
  "Real Postgres RLS isolation (including query with WHERE clause removed)",
  () => {
    it("blocks cross-tenant reads even when WHERE org_id is omitted under stockroom_app", async () => {
      const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const pubSchema = `t7_pub_${suffix}`;
      const stgSchema = `t7_stg_${suffix}`;

      await withPgClient({ DATABASE_URL: getTestEnv().DATABASE_URL }, async (owner) => {
        await owner.query(`CREATE SCHEMA "${pubSchema}"`);
        await owner.query(`CREATE SCHEMA "${stgSchema}"`);
        try {
          const transformSql = (sql: string) =>
            sql
              .replace(
                /CREATE SCHEMA IF NOT EXISTS staging;/gi,
                `CREATE SCHEMA IF NOT EXISTS "${stgSchema}";`,
              )
              .replace(/\bSCHEMA public\b/gi, `SCHEMA "${pubSchema}"`)
              .replace(/\bSCHEMA staging\b/gi, `SCHEMA "${stgSchema}"`)
              .replace(/\bstaging\./g, `"${stgSchema}".`);

          await runSqlMigrations(owner, getTestEnv().SALES_MIGRATIONS, {
            trackingSchema: pubSchema,
            searchPath: [pubSchema, "public"],
            transformSql,
          });

          await owner.query(`SET search_path TO "${pubSchema}"`);
          await owner.query("BEGIN");
          await owner.query(`SELECT set_config('app.tenant_id', 'org-a', true)`);
          await owner.query(
            `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
             VALUES ('org-a', 'PKR', 7, 25000)`,
          );
          await owner.query("COMMIT");

          await withPgClient(
            { DATABASE_URL: getTestEnv().APP_DATABASE_URL },
            async (app) => {
              await app.query(`SET search_path TO "${pubSchema}"`);
              await app.query("BEGIN");
              await app.query(`SELECT set_config('app.tenant_id', 'org-b', true)`);
              // Deliberately omit WHERE org_id — RLS must still return 0 rows!
              const leakCheck = await app.query(`SELECT * FROM company_settings`);
              expect(leakCheck.rows).toHaveLength(0);
              await app.query("ROLLBACK");
            },
          );
        } finally {
          await owner.query("SET search_path TO public").catch(() => {});
          await owner.query(`DROP SCHEMA IF EXISTS "${stgSchema}" CASCADE`).catch(() => {});
          await owner.query(`DROP SCHEMA IF EXISTS "${pubSchema}" CASCADE`).catch(() => {});
        }
      });
    });
  },
);
