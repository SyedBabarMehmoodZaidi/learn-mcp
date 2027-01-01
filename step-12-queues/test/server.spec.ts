import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { signJWT } from "better-auth/plugins";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import {
  createPgClient,
  forTenant,
  resolveConnectionString,
  sanitizePostgresErrorMessage,
  withPgClient,
} from "../src/db";
import { BUSINESS_QUESTIONS } from "../src/sales";
import {
  runSqlMigrations,
  type MigrationFile,
} from "../src/sales-migrations";
import {
  deleteTestOrganizationSalesData,
  seedCompanySalesData,
} from "../src/sales-seed";

const BASE_URL = "https://example.com";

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

type TestUser = {
  userId: string;
  email: string;
  name: string;
  cookie: string;
  organizationId: string;
  role: string;
  accessToken: string;
  clientId: string;
};

type TestEnv = Env & {
  TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>;
  SALES_MIGRATIONS: MigrationFile[];
  SALES_SOURCE: string;
  DATABASE_URL?: string;
  APP_DATABASE_URL?: string;
};

const createdTestOrgIds = new Set<string>();

function hasRealPostgres(): boolean {
  const url = getTestEnv().DATABASE_URL?.trim() ?? "";
  return url.length > 0 && !url.includes("USER:PASSWORD@HOST");
}

function getOwnerDbEnv(): { DATABASE_URL: string } {
  const url = getTestEnv().DATABASE_URL?.trim() ?? "";
  if (!url) {
    throw new Error("DATABASE_URL is missing in .dev.vars.");
  }
  return { DATABASE_URL: url };
}

function getAppDbEnv(): { DATABASE_URL: string } {
  const appUrl = getTestEnv().APP_DATABASE_URL?.trim() ?? "";
  if (!appUrl) {
    throw new Error(
      "HYPERDRIVE_LOCAL_URL is missing in .dev.vars. Add the stockroom_app connection string (direct Neon URL for stockroom_app) to run real RLS enforcement tests without bypassing RLS.",
    );
  }
  return { DATABASE_URL: appUrl };
}

function getTestEnv(): TestEnv {
  return env as TestEnv;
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

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = toBase64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

async function registerTestClient(
  name = "Test MCP Client",
): Promise<{ clientId: string; redirectUri: string }> {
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
  expect(typeof data.client_id).toBe("string");
  return { clientId: data.client_id, redirectUri };
}

async function signUpUser(
  name: string,
  email: string,
  password = "Password1234!",
): Promise<{ userId: string; cookie: string }> {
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

async function signInUser(
  email: string,
  password = "Password1234!",
): Promise<string> {
  const res = await SELF.fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res.headers.get("set-cookie"));
}

/**
 * Runs the real OAuth 2.1 Authorization Code + PKCE flow through Better Auth's
 * /oauth2/authorize, optional /select-organization, /consent, and /oauth2/token endpoints.
 */
async function obtainOAuthToken(options: {
  cookie: string;
  clientId: string;
  redirectUri: string;
  selectOrgId?: string;
}): Promise<{ accessToken: string; refreshToken?: string }> {
  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", options.clientId);
  authorizeUrl.searchParams.set("redirect_uri", options.redirectUri);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  let nextUrl: string | null = authorizeUrl.toString();
  let code: string | null = null;

  for (let step = 0; step < 6 && nextUrl; step++) {
    const parsed = new URL(nextUrl, BASE_URL);
    if (parsed.origin === "http://127.0.0.1:4321") {
      code = parsed.searchParams.get("code");
      expect(parsed.searchParams.get("state")).toBe(state);
      break;
    }

    const res = await SELF.fetch(parsed.toString(), {
      method: "GET",
      headers: { cookie: options.cookie },
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      nextUrl = res.headers.get("location");
      continue;
    }

    if (!res.ok) {
      throw new Error(
        `Unexpected status ${res.status} on ${parsed.pathname}: ${await res.text()}`,
      );
    }
    const rawQuery = parsed.search.slice(1);

    if (parsed.pathname === "/select-organization") {
      const targetOrgId = options.selectOrgId;
      expect(targetOrgId).toBeDefined();

      const setActiveRes = await SELF.fetch(
        `${BASE_URL}/api/auth/organization/set-active`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            origin: BASE_URL,
            cookie: options.cookie,
          },
          body: JSON.stringify({ organizationId: targetOrgId }),
        },
      );
      expect(setActiveRes.status).toBe(200);

      const contRes = await SELF.fetch(
        `${BASE_URL}/api/auth/oauth2/continue`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            origin: BASE_URL,
            cookie: options.cookie,
          },
          body: JSON.stringify({ postLogin: true, oauth_query: rawQuery }),
        },
      );
      expect(contRes.status).toBe(200);
      const contData = (await contRes.json()) as { url?: string };
      nextUrl = contData.url ?? null;
      continue;
    }

    if (parsed.pathname === "/consent") {
      const consentRes = await SELF.fetch(
        `${BASE_URL}/api/auth/oauth2/consent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            origin: BASE_URL,
            cookie: options.cookie,
          },
          body: JSON.stringify({ accept: true, oauth_query: rawQuery }),
        },
      );
      expect(consentRes.status).toBe(200);
      const consentData = (await consentRes.json()) as { url?: string };
      nextUrl = consentData.url ?? null;
      continue;
    }

    throw new Error(`Unexpected OAuth page in flow: ${parsed.pathname}`);
  }

  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      code_verifier: verifier,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      resource: `${BASE_URL}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    token_type: string;
  };
  expect(tokenBody.token_type).toBe("Bearer");
  return {
    accessToken: tokenBody.access_token,
    refreshToken: tokenBody.refresh_token,
  };
}

async function createProvisionedUser(
  label: string,
): Promise<TestUser> {
  const unique = crypto.randomUUID().slice(0, 8);
  const email = `${label}-${unique}@example.com`;
  const name = `${label} User`;
  const { userId, cookie } = await signUpUser(name, email);

  const memberRow = await env.AUTH_DB.prepare(
    `SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1`,
  )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();
  expect(memberRow).toBeTruthy();

  const { clientId, redirectUri } = await registerTestClient(`Client ${label}`);
  const { accessToken } = await obtainOAuthToken({
    cookie,
    clientId,
    redirectUri,
  });

  return {
    userId,
    email,
    name,
    cookie,
    organizationId: memberRow!.organizationId,
    role: memberRow!.role,
    accessToken,
    clientId,
  };
}

async function callMcpRaw(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  return SELF.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
}

async function callMcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcResponse> {
  const response = await callMcpRaw(method, params, token);
  expect(response.ok).toBe(true);

  const body = await response.text();
  const dataLine = body
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"));

  return JSON.parse(
    dataLine ? dataLine.slice(5).trim() : body,
  ) as RpcResponse;
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<RpcResponse> {
  return callMcp(token, "tools/call", {
    name,
    arguments: args,
  });
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

describe("Authentication, organizations, and OAuth discovery", () => {
  it("creates a user, personal company, and admin membership on signup", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const { userId } = await signUpUser(
      "Alice Founder",
      `alice-${unique}@example.com`,
    );

    const memberships = await env.AUTH_DB.prepare(
      `SELECT m.organizationId, m.role, o.name
       FROM member m
       INNER JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ?`,
    )
      .bind(userId)
      .all<{ organizationId: string; role: string; name: string }>();

    expect(memberships.results).toHaveLength(1);
    expect(memberships.results[0].role).toBe("admin");
    expect(memberships.results[0].name).toContain("Alice Founder");
  });

  it("supports login and persistent sessions without duplicating personal companies", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const email = `bob-${unique}@example.com`;
    const { userId } = await signUpUser("Bob Repeat", email);

    const cookie1 = await signInUser(email);
    const cookie2 = await signInUser(email);

    const sessionRes = await SELF.fetch(`${BASE_URL}/api/auth/get-session`, {
      method: "GET",
      headers: { cookie: cookie2 },
    });
    expect(sessionRes.status).toBe(200);
    const sessionData = (await sessionRes.json()) as {
      user: { id: string };
      session: { activeOrganizationId?: string | null };
    };
    expect(sessionData.user.id).toBe(userId);
    expect(sessionData.session.activeOrganizationId).toBeTruthy();

    const orgCount = await env.AUTH_DB.prepare(
      `SELECT COUNT(*) as total FROM member WHERE userId = ?`,
    )
      .bind(userId)
      .first<{ total: number }>();

    expect(cookie1).toBeTruthy();
    expect(orgCount?.total).toBe(1);
  });

  it("serves OAuth protected resource and authorization server metadata", async () => {
    const prmRes = await SELF.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe(`${BASE_URL}/mcp`);
    expect(prm.authorization_servers).toContain(`${BASE_URL}/api/auth`);

    const asRes = await SELF.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server/api/auth`,
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      registration_endpoint?: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    expect(asMeta.issuer).toBe(`${BASE_URL}/api/auth`);
    expect(asMeta.registration_endpoint).toBe(
      `${BASE_URL}/api/auth/oauth2/register`,
    );
  });

  it("renders login page and rejects tampered OAuth query signatures", async () => {
    const loginRes = await SELF.fetch(`${BASE_URL}/login`);
    expect(loginRes.status).toBe(200);
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain("Stockroom Sales MCP");
    expect(loginHtml).toContain("Signing in...");

    const badSigRes = await SELF.fetch(
      `${BASE_URL}/login?client_id=test&sig=tampered&exp=9999999999`,
    );
    expect(badSigRes.status).toBe(400);
  });

  it("shows signed-in confirmation with active company, role, and MCP URL after direct login", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const { cookie } = await signUpUser(
      "Direct Login User",
      `direct-${unique}@example.com`,
    );
    const signedInRes = await SELF.fetch(`${BASE_URL}/login`, {
      headers: { cookie },
    });
    expect(signedInRes.status).toBe(200);
    const signedInHtml = await signedInRes.text();
    expect(signedInHtml).toContain("Signed in");
    expect(signedInHtml).toContain("Direct Login User");
    expect(signedInHtml).toContain("admin");
    expect(signedInHtml).toContain(`${BASE_URL}/mcp`);
    expect(signedInHtml).toContain("signout-btn");
    expect(signedInHtml).not.toContain('id="signin-form"');
  });

  it("requires explicit organization selection when a user belongs to multiple organizations", async () => {
    const user = await createProvisionedUser("multiorg");

    const secondOrgId = crypto.randomUUID();
    const secondMemberId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`,
      ).bind(secondOrgId, "Second Company", `second-${secondOrgId}`, nowIso),
      env.AUTH_DB.prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`,
      ).bind(secondMemberId, secondOrgId, user.userId, "member", nowIso),
      env.AUTH_DB.prepare(
        `INSERT INTO tenants (org_id, tier, db_binding, created_at, updated_at) VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
      ).bind(secondOrgId, nowIso, nowIso),
    ]);

    const freshCookie = await signInUser(user.email);
    const { clientId, redirectUri } = await registerTestClient("MultiOrgClient");
    const { accessToken } = await obtainOAuthToken({
      cookie: freshCookie,
      clientId,
      redirectUri,
      selectOrgId: secondOrgId,
    });

    // In secondOrgId, the user has role "member" so admin-only list_company_members is denied.
    const denied = await callTool(accessToken, "list_company_members");
    expect(denied.result?.isError).toBe(true);
    expect(
      (denied.result?.content as Array<{ text?: string }>)?.[0]?.text,
    ).toContain("Admin access required");
  });
});

describe("MCP token validation", () => {
  it("rejects /mcp requests without a bearer token with 401 and WWW-Authenticate", async () => {
    const res = await callMcpRaw("tools/list");
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("rejects malformed or untrusted-signature tokens", async () => {
    const malformed = await callMcpRaw("tools/list", {}, "not-a-jwt");
    expect(malformed.status).toBe(401);

    const { privateKey } = await generateKeyPair("EdDSA");
    const forged = await new SignJWT({
      sub: "fake-user",
      azp: "fake-client",
      org_id: "fake-org",
    })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(`${BASE_URL}/api/auth`)
      .setAudience(`${BASE_URL}/mcp`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const forgedRes = await callMcpRaw("tools/list", {}, forged);
    expect(forgedRes.status).toBe(401);
  });

  it("rejects a valid server-signed token issued for the wrong audience", async () => {
    const user = await createProvisionedUser("wrong-aud");
    const auth = createAuth(getTestEnv());
    const authCtx = await auth.$context;
    const now = Math.floor(Date.now() / 1000);

    const wrongAudienceToken = await signJWT(
      { context: authCtx } as Parameters<typeof signJWT>[0],
      {
        options: undefined,
        payload: {
          iss: `${BASE_URL}/api/auth`,
          sub: user.userId,
          aud: `${BASE_URL}/other-mcp`,
          azp: user.clientId,
          org_id: user.organizationId,
          iat: now,
          exp: now + 300,
        },
      },
    );

    const res = await callMcpRaw("tools/list", {}, wrongAudienceToken);
    expect(res.status).toBe(401);
  });

  it("rejects an expired server-signed token", async () => {
    const user = await createProvisionedUser("expired");
    const auth = createAuth(getTestEnv());
    const authCtx = await auth.$context;
    const now = Math.floor(Date.now() / 1000);

    const expiredToken = await signJWT(
      { context: authCtx } as Parameters<typeof signJWT>[0],
      {
        options: undefined,
        payload: {
          iss: `${BASE_URL}/api/auth`,
          sub: user.userId,
          aud: `${BASE_URL}/mcp`,
          azp: user.clientId,
          org_id: user.organizationId,
          iat: now - 600,
          exp: now - 60,
        },
      },
    );

    const res = await callMcpRaw("tools/list", {}, expiredToken);
    expect(res.status).toBe(401);
  });
});

describe("Tenant isolation and admin authorization", () => {
  it("enforces admin role on list_company_members and hides private user emails", async () => {
    const adminUser = await createProvisionedUser("sameorg-a");
    const memberUnique = crypto.randomUUID().slice(0, 8);
    const { userId: memberUserId } = await signUpUser(
      "SameOrg Member",
      `sameorg-b-${memberUnique}@example.com`,
    );

    // Replace member's personal org with membership in adminUser's organization as a normal member.
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(
        memberUserId,
      ),
      env.AUTH_DB.prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        adminUser.organizationId,
        memberUserId,
        "member",
        new Date().toISOString(),
      ),
    ]);

    const memberCookie = await signInUser(
      `sameorg-b-${memberUnique}@example.com`,
    );
    const { clientId, redirectUri } = await registerTestClient("SameOrgB");
    const { accessToken: memberToken } = await obtainOAuthToken({
      cookie: memberCookie,
      clientId,
      redirectUri,
    });

    // Confirm a member cannot call admin-only list_company_members.
    const memberAdminAttempt = await callTool(
      memberToken,
      "list_company_members",
    );
    expect(memberAdminAttempt.result?.isError).toBe(true);
    expect(
      (memberAdminAttempt.result?.content as Array<{ text?: string }>)?.[0]
        ?.text,
    ).toContain("Admin access required");

    // Confirm the org admin CAN call list_company_members and sees only their org's members without emails.
    const adminList = await callTool(
      adminUser.accessToken,
      "list_company_members",
    );
    expect(adminList.result?.isError).not.toBe(true);
    const membersPayload = adminList.result?.structuredContent as {
      organizationId: string;
      members: Array<{ userId: string; name: string; role: string }>;
    };
    expect(membersPayload.organizationId).toBe(adminUser.organizationId);
    expect(membersPayload.members.map((m) => m.userId)).toEqual(
      expect.arrayContaining([adminUser.userId, memberUserId]),
    );
    expect(JSON.stringify(membersPayload)).not.toContain("@example.com");
  });

  it("reflects role demotion and membership removal immediately on subsequent requests", async () => {
    const user = await createProvisionedUser("rolechange");

    const allowedBefore = await callTool(
      user.accessToken,
      "list_company_members",
    );
    expect(allowedBefore.result?.isError).not.toBe(true);

    // Demote user from admin to member in D1; existing bearer token must lose admin rights immediately.
    await env.AUTH_DB.prepare(
      `UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?`,
    )
      .bind("member", user.userId, user.organizationId)
      .run();

    const deniedAfterDemotion = await callTool(
      user.accessToken,
      "list_company_members",
    );
    expect(deniedAfterDemotion.result?.isError).toBe(true);

    // Remove user's membership completely; subsequent /mcp requests must be rejected with 403.
    await env.AUTH_DB.prepare(
      `DELETE FROM member WHERE userId = ? AND organizationId = ?`,
    )
      .bind(user.userId, user.organizationId)
      .run();

    const afterRemoval = await callMcpRaw(
      "tools/list",
      {},
      user.accessToken,
    );
    expect(afterRemoval.status).toBe(403);
  });
});

describe("PostgreSQL client, Hyperdrive routing, RLS migration, and query-audit security", () => {
  it("attaches a pg.Client error listener and redacts connection URLs", () => {
    const client = createPgClient(
      "postgresql://user:supersecret@db.example.com/neondb?sslmode=require",
    );
    expect(client.listenerCount("error")).toBeGreaterThanOrEqual(1);
    expect(
      sanitizePostgresErrorMessage(
        new Error(
          "connect failed postgresql://user:supersecret@db.example.com/neondb?sslmode=require",
        ),
      ),
    ).not.toContain("supersecret");
  });

  it("prefers HYPERDRIVE connectionString over DATABASE_URL and requires non-empty tenant ID in forTenant", async () => {
    expect(
      resolveConnectionString({
        HYPERDRIVE: { connectionString: "postgresql://hd-role@hd-host/neondb" } as Hyperdrive,
        DATABASE_URL: "postgresql://direct-role@direct-host/neondb",
      }),
    ).toBe("postgresql://hd-role@hd-host/neondb");

    expect(
      resolveConnectionString({
        DATABASE_URL: "postgresql://direct-role@direct-host/neondb",
      }),
    ).toBe("postgresql://direct-role@direct-host/neondb");

    await expect(
      forTenant(
        { DATABASE_URL: "postgresql://direct-role@direct-host/neondb" },
        { organizationId: "   " },
        async () => "unreachable",
      ),
    ).rejects.toThrow("Verified organizationId is required");
  });

  it("enforces NOBYPASSRLS, FORCE RLS, USING/WITH CHECK, and REVOKE TRUNCATE in 0005_rls_and_app_role.sql", () => {
    const rlsFile = getTestEnv().SALES_MIGRATIONS.find(
      (m) => m.name === "0005_rls_and_app_role.sql",
    );
    expect(rlsFile).toBeDefined();
    const sql = rlsFile!.sql;

    expect(sql).toContain("NOBYPASSRLS");
    expect(sql).toContain("stockroom_app");
    expect(sql).toContain("REVOKE TRUNCATE");

    for (const table of [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
      "staging.flat_sales",
    ]) {
      expect(sql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`CREATE POLICY tenant_isolation ON ${table}`);
    }

    expect(sql).toContain("USING (org_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain(
      "WITH CHECK (org_id = current_setting('app.tenant_id', true))",
    );
  });

  it("audits src/sales.ts so every MCP tool uses forTenant and every business SQL query filters on org_id", () => {
    const source = getTestEnv().SALES_SOURCE;
    // Every tool handler must execute through forTenant, never raw withPgClient.
    expect(source).not.toContain("withPgClient");

    const registerSection = source.slice(
      source.indexOf("export function registerSalesTools"),
    );
    const forTenantMatches = registerSection.match(/forTenant\(/g) ?? [];
    expect(forTenantMatches.length).toBeGreaterThanOrEqual(6);

    // Every SQL template query targeting business tables must filter explicitly by org_id.
    const sqlBlocks = [...source.matchAll(/\.query(?:<[^>]+>)?\(\s*`([\s\S]*?)`/g)].map(
      (m) => m[1],
    );
    const businessTablePattern =
      /\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:staging\.flat_sales|categories|customers|products|orders|order_items)\b/i;

    const checkedBusinessQueries = sqlBlocks.filter(
      (sql) =>
        businessTablePattern.test(sql) &&
        !/information_schema\.columns|pg_constraint/i.test(sql),
    );
    expect(checkedBusinessQueries.length).toBeGreaterThanOrEqual(15);

    for (const sql of checkedBusinessQueries) {
      expect(sql).toMatch(/\borg_id\b/i);
    }
  });

  it("advertises all Step 06 tools with proper readOnlyHint and write annotations via MCP tools/list", async () => {
    const user = await createProvisionedUser("tools-meta");
    const listed = await callMcp(user.accessToken, "tools/list");
    const tools = listed.result?.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const readOnlyTool of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "list_company_members",
    ]) {
      expect(byName.get(readOnlyTool)?.annotations?.readOnlyHint).toBe(true);
    }

    const createOrderTool = byName.get("create_order");
    expect(createOrderTool).toBeDefined();
    expect(createOrderTool?.annotations?.readOnlyHint).toBe(false);
    expect(createOrderTool?.annotations?.destructiveHint).toBe(false);
    expect(byName.has("create_note")).toBe(false);
  });
});

describe.runIf(hasRealPostgres())("Real Neon Postgres migrations, RLS Data Matrix, planted bugs, and Step 06 tools", () => {
  afterAll(async () => {
    if (createdTestOrgIds.size > 0) {
      await withPgClient(getOwnerDbEnv(), (client) =>
        deleteTestOrganizationSalesData(client, [...createdTestOrgIds]),
      );
      createdTestOrgIds.clear();
    }
  });

  it("applies 0001-0009 idempotently, verifies NOBYPASSRLS role and FORCE RLS fail-closed behavior, and catches planted bugs", async () => {
    const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const pubSchema = `test_pub_${suffix}`;
    const stgSchema = `test_stg_${suffix}`;

    await withPgClient(getOwnerDbEnv(), async (client) => {
      await client.query(`CREATE SCHEMA "${pubSchema}"`);
      await client.query(`CREATE SCHEMA "${stgSchema}"`);

      try {
        const transformSql = (sql: string) =>
          sql
            .replace(/CREATE SCHEMA IF NOT EXISTS staging;/gi, `CREATE SCHEMA IF NOT EXISTS "${stgSchema}";`)
            .replace(/\bSCHEMA public\b/gi, `SCHEMA "${pubSchema}"`)
            .replace(/\bSCHEMA staging\b/gi, `SCHEMA "${stgSchema}"`)
            .replace(/\bstaging\./g, `"${stgSchema}".`);

        const firstRun = await runSqlMigrations(
          client,
          getTestEnv().SALES_MIGRATIONS,
          {
            trackingSchema: pubSchema,
            searchPath: [pubSchema, "public"],
            transformSql,
          },
        );
        expect(firstRun.applied).toEqual([
          "0001_staging_flat_sales.sql",
          "0002_first_normal_form.sql",
          "0003_second_normal_form.sql",
          "0004_third_normal_form.sql",
          "0005_rls_and_app_role.sql",
          "0006_company_settings.sql",
          "0007_pgvector_policies.sql",
          "0008_company_playbook.sql",
          "0009_draft_order_idempotency.sql",
          "0010_order_imports.sql",
        ]);

        const secondRun = await runSqlMigrations(
          client,
          getTestEnv().SALES_MIGRATIONS,
          {
            trackingSchema: pubSchema,
            searchPath: [pubSchema, "public"],
            transformSql,
          },
        );
        expect(secondRun.applied).toEqual([]);
        expect(secondRun.skipped).toEqual(firstRun.applied);

        await client.query(`SET search_path TO "${pubSchema}"`);

        // Verify least-privilege role flags in pg_roles
        const roleInfo = await client.query<{
          rolbypassrls: boolean;
          rolsuper: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
        }>(
          `SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'`,
        );
        expect(roleInfo.rows[0]).toEqual({
          rolbypassrls: false,
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
        });

        // Verify TRUNCATE & schema CREATE revoked from connector role
        const privCheck = await client.query<{
          can_truncate_orders: boolean;
          can_create_schema: boolean;
        }>(
          `SELECT
             has_table_privilege('stockroom_app', '"${pubSchema}".orders', 'TRUNCATE') AS can_truncate_orders,
             has_schema_privilege('stockroom_app', '${pubSchema}', 'CREATE') AS can_create_schema`,
        );
        expect(privCheck.rows[0].can_truncate_orders).toBe(false);
        expect(privCheck.rows[0].can_create_schema).toBe(false);

        // Seed Org A inside the ephemeral RLS-enforced schema using the owner connection.
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.tenant_id', 'org-a', true)`);
        await client.query(
          `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES ('org-a', 'cat-1', 'Hardware', 0.17)`,
        );
        await client.query(
          `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ('org-a', 'p-1', 'cat-1', 'SKU-1', 'Monitor', 300.00)`,
        );
        await client.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-a', 'c-1', 'Alice', 'alice@example.com', 'Lahore')`,
        );
        await client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ('org-a', 'o-1', 'c-1', '2025-05-01', 'paid')`,
        );
        await client.query(
          `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ('org-a', 'o-1', 1, 'p-1', 2, 300.00)`,
        );
        await client.query("COMMIT");

        // Run all actual RLS enforcement checks using a SEPARATE `stockroom_app` connection
        // (NOBYPASSRLS). Never rely on neondb_owner (rolbypassrls = true) or SET ROLE.
        const appEnv = getAppDbEnv();
        await withPgClient(appEnv, async (appClient) => {
          await appClient.query(`SET search_path TO "${pubSchema}"`);

          // Positive control: stockroom_app as Org A CAN see Org A rows.
          await appClient.query("BEGIN");
          await appClient.query(`SELECT set_config('app.tenant_id', 'org-a', true)`);
          const orgACount = await appClient.query(`SELECT COUNT(*)::int AS cnt FROM orders`);
          expect(orgACount.rows[0].cnt).toBe(1);
          await appClient.query("COMMIT");

          // Planted Bug 2 / Fail-Closed check: query outside forTenant (no app.tenant_id set) sees 0 rows across every business table.
          for (const table of [
            "categories",
            "customers",
            "products",
            "orders",
            "order_items",
            `"${stgSchema}".flat_sales`,
          ]) {
            const res = await appClient.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
            expect(res.rows[0].cnt).toBe(0);
          }

          // Data Matrix as Org B against every business table sees 0 Org A rows and rejects cross-tenant writes.
          await appClient.query("BEGIN");
          await appClient.query(`SELECT set_config('app.tenant_id', 'org-b', true)`);
          for (const table of [
            "categories",
            "customers",
            "products",
            "orders",
            "order_items",
            `"${stgSchema}".flat_sales`,
          ]) {
            const res = await appClient.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
            expect(res.rows[0].cnt).toBe(0);
          }
          await expect(
            appClient.query(
              `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES ('org-a', 'cat-leak', 'Leak', 0.10)`,
            ),
          ).rejects.toThrow();
          await appClient.query("ROLLBACK");
        });

        // Planted Bug 1: Owner temporarily replaces policy with WITH CHECK (true);
        // stockroom_app as Org B CAN then insert a row tagged org-a (proving the Data Matrix catches it).
        await client.query(`DROP POLICY tenant_isolation ON categories`);
        await client.query(
          `CREATE POLICY tenant_isolation ON categories FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)`,
        );
        try {
          await withPgClient(appEnv, async (appClient) => {
            await appClient.query(`SET search_path TO "${pubSchema}"`);
            await appClient.query("BEGIN");
            await appClient.query(`SELECT set_config('app.tenant_id', 'org-b', true)`);
            await appClient.query(
              `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES ('org-a', 'cat-bug1', 'Leaked', 0.10)`,
            );
            await appClient.query("ROLLBACK");
          });
        } finally {
          await client.query(`DROP POLICY IF EXISTS tenant_isolation ON categories`);
          await client.query(
            `CREATE POLICY tenant_isolation ON categories AS PERMISSIVE FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true))`,
          );
        }
      } finally {
        await client.query("SET search_path TO public").catch(() => { });
        await client
          .query(`DROP SCHEMA IF EXISTS "${stgSchema}" CASCADE`)
          .catch(() => { });
        await client
          .query(`DROP SCHEMA IF EXISTS "${pubSchema}" CASCADE`)
          .catch(() => { });
      }
    });
  });

  it("supports paginated list_orders, get_sales_summary, transactional create_order, rollback, and uniform not-found errors", async () => {
    const userA = await createProvisionedUser("step6-a");
    const userB = await createProvisionedUser("step6-b");
    createdTestOrgIds.add(userA.organizationId);
    createdTestOrgIds.add(userB.organizationId);

    await withPgClient(getOwnerDbEnv(), async (client) => {
      await seedCompanySalesData(client, userA.organizationId);
      await seedCompanySalesData(client, userB.organizationId);
    });

    // Cursor pagination over User A orders
    const page1 = await callTool(userA.accessToken, "list_orders", {
      limit: 5,
      status: "paid",
    });
    expect(page1.result?.isError).not.toBe(true);
    const p1 = page1.result?.structuredContent as {
      hasMore: boolean;
      nextCursor: string | null;
      orders: Array<{ orderId: string; status: string }>;
    };
    expect(p1.orders).toHaveLength(5);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    const page2 = await callTool(userA.accessToken, "list_orders", {
      limit: 5,
      status: "paid",
      cursor: p1.nextCursor!,
    });
    const p2 = page2.result?.structuredContent as {
      orders: Array<{ orderId: string }>;
    };
    expect(p2.orders).toHaveLength(5);
    const ids1 = new Set(p1.orders.map((o) => o.orderId));
    expect(p2.orders.every((o) => !ids1.has(o.orderId))).toBe(true);

    // Summary tool grouped by product
    const summaryRes = await callTool(userA.accessToken, "get_sales_summary", {
      groupBy: "product",
      status: "paid",
      limit: 5,
    });
    expect(summaryRes.result?.isError).not.toBe(true);
    const summary = summaryRes.result?.structuredContent as {
      totals: { orderCount: number; totalRevenue: number };
      rows: Array<{ key: string; revenue: number }>;
    };
    expect(summary.totals.orderCount).toBeGreaterThanOrEqual(15);
    expect(summary.rows).toHaveLength(5);

    // Transactional create_order copies current catalog_price into unit_price
    const createdRes = await callTool(userA.accessToken, "create_order", {
      customerId: "cust-nadia",
      orderDate: "2025-12-28",
      status: "paid",
      items: [
        { productId: "prod-monitor", quantity: 2 },
        { productId: "prod-mouse", quantity: 1 },
      ],
    });
    expect(createdRes.result?.isError).not.toBe(true);
    const created = createdRes.result?.structuredContent as {
      orderId: string;
      orderTotal: number;
      items: Array<{ productId: string; unitPrice: number }>;
    };
    expect(created.orderTotal).toBe(800);
    expect(created.items[0].unitPrice).toBe(380);

    // Failed write (invalid product on second line) rolls back entire order cleanly
    const beforeCount = (
      await callTool(userA.accessToken, "list_orders", {
        customerId: "cust-bilal",
        limit: 25,
      })
    ).result?.structuredContent as { orders: unknown[] };

    const failedCreate = await callTool(userA.accessToken, "create_order", {
      customerId: "cust-bilal",
      status: "pending",
      items: [
        { productId: "prod-monitor", quantity: 1 },
        { productId: "prod-nonexistent", quantity: 1 },
      ],
    });
    expect(failedCreate.result?.isError).toBe(true);

    const afterCount = (
      await callTool(userA.accessToken, "list_orders", {
        customerId: "cust-bilal",
        limit: 25,
      })
    ).result?.structuredContent as { orders: unknown[] };
    expect(afterCount.orders).toHaveLength(beforeCount.orders.length);

    // Uniform "Customer not found." error whether missing or owned only by another company
    await withPgClient(getOwnerDbEnv(), async (client) => {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        userA.organizationId,
      ]);
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-only-a', 'Secret A', 'secreta@example.com', 'Lahore')`,
        [userA.organizationId],
      );
      await client.query("COMMIT");
    });

    const missingErr = await callTool(userB.accessToken, "create_order", {
      customerId: "cust-does-not-exist",
      items: [{ productId: "prod-monitor", quantity: 1 }],
    });
    const crossTenantErr = await callTool(userB.accessToken, "create_order", {
      customerId: "cust-only-a",
      items: [{ productId: "prod-monitor", quantity: 1 }],
    });
    expect(missingErr.result?.isError).toBe(true);
    expect(crossTenantErr.result?.isError).toBe(true);
    expect(
      (missingErr.result?.content as Array<{ text?: string }>)?.[0]?.text,
    ).toBe(
      (crossTenantErr.result?.content as Array<{ text?: string }>)?.[0]?.text,
    );
  });

  it("answers all 10 business questions, compares flat vs 3NF, and isolates sales by tenant", async () => {
    const userA = await createProvisionedUser("sales-q");
    const userB = await createProvisionedUser("tenant-b");
    const unseededUser = await createProvisionedUser("tenant-c");
    createdTestOrgIds.add(userA.organizationId);
    createdTestOrgIds.add(userB.organizationId);

    await withPgClient(getOwnerDbEnv(), async (client) => {
      await seedCompanySalesData(client, userA.organizationId);
      await seedCompanySalesData(client, userB.organizationId);
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        userB.organizationId,
      ]);
      await client.query(
        `UPDATE customers SET name = 'OrgB Exclusive VIP' WHERE org_id = $1 AND customer_id = 'cust-nadia'`,
        [userB.organizationId],
      );
      await client.query("COMMIT");
    });

    for (const question of BUSINESS_QUESTIONS) {
      const res = await callTool(userA.accessToken, "answer_business_question", {
        question,
        limit: 10,
      });
      expect(res.result?.isError).not.toBe(true);
      const payload = res.result?.structuredContent as {
        question: string;
        organizationId: string;
        rows: Array<Record<string, unknown>>;
      };
      expect(payload.question).toBe(question);
      expect(payload.organizationId).toBe(userA.organizationId);
      expect(payload.rows.length).toBeGreaterThan(0);
    }

    const cCustomers = await callTool(
      unseededUser.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    expect(
      (cCustomers.result?.structuredContent as { rows: unknown[] }).rows,
    ).toHaveLength(0);

    const aCustomers = await callTool(
      userA.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    expect(JSON.stringify(aCustomers.result?.structuredContent)).toContain(
      "Nadia Khan",
    );
    expect(JSON.stringify(aCustomers.result?.structuredContent)).not.toContain(
      "OrgB Exclusive VIP",
    );

    const bCustomers = await callTool(
      userB.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    expect(JSON.stringify(bCustomers.result?.structuredContent)).toContain(
      "OrgB Exclusive VIP",
    );

    const cmp = await callTool(userA.accessToken, "compare_designs", {
      aspect: "data_anomalies",
    });
    expect(cmp.result?.isError).not.toBe(true);
    expect(JSON.stringify(cmp.result?.structuredContent)).toContain(
      "prod-keyboard, prod-mouse",
    );
  });
});
