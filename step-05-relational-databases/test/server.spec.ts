import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { signJWT } from "better-auth/plugins";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import {
  createPgClient,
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
};

const createdTestOrgIds = new Set<string>();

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

describe("PostgreSQL client, migrations, and 1NF-3NF constraints", () => {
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

  it("applies numbered migrations idempotently and enforces NOT NULL, CHECK, UNIQUE, and composite tenant FKs", async () => {
    const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const pubSchema = `test_pub_${suffix}`;
    const stgSchema = `test_stg_${suffix}`;

    await withPgClient(getTestEnv(), async (client) => {
      await client.query(`CREATE SCHEMA "${pubSchema}"`);
      await client.query(`CREATE SCHEMA "${stgSchema}"`);

      try {
        const transformSql = (sql: string) =>
          sql
            .replace(/CREATE SCHEMA IF NOT EXISTS staging;/gi, `CREATE SCHEMA IF NOT EXISTS "${stgSchema}";`)
            .replace(/\bstaging\./g, `"${stgSchema}".`);

        const firstRun = await runSqlMigrations(
          client,
          getTestEnv().SALES_MIGRATIONS,
          {
            trackingSchema: pubSchema,
            searchPath: [pubSchema],
            transformSql,
          },
        );
        expect(firstRun.applied).toEqual([
          "0001_staging_flat_sales.sql",
          "0002_first_normal_form.sql",
          "0003_second_normal_form.sql",
          "0004_third_normal_form.sql",
        ]);
        expect(firstRun.skipped).toEqual([]);

        const secondRun = await runSqlMigrations(
          client,
          getTestEnv().SALES_MIGRATIONS,
          {
            trackingSchema: pubSchema,
            searchPath: [pubSchema],
            transformSql,
          },
        );
        expect(secondRun.applied).toEqual([]);
        expect(secondRun.skipped).toEqual(firstRun.applied);

        await client.query(`SET search_path TO "${pubSchema}"`);

        // 1. NOT NULL constraint on customer email
        await expect(
          client.query(
            `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-a', 'c1', 'Alice', NULL, 'Lahore')`,
          ),
        ).rejects.toThrow();

        // 2. CHECK constraint on category tax_rate (0..1)
        await expect(
          client.query(
            `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES ('org-a', 'cat-bad', 'Bad', 1.25)`,
          ),
        ).rejects.toThrow();

        // 3. Seed two isolated tenants to check UNIQUE and composite FK rules
        await client.query(
          `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES ('org-a', 'cat-1', 'Hardware', 0.17), ('org-b', 'cat-1', 'Hardware', 0.17)`,
        );
        await client.query(
          `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ('org-a', 'p-1', 'cat-1', 'SKU-1', 'Monitor', 300.00)`,
        );
        await client.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-a', 'c-1', 'Alice', 'shared@example.com', 'Lahore')`,
        );

        // UNIQUE (org_id, email): duplicate email in SAME org fails; same email in DIFFERENT org succeeds
        await expect(
          client.query(
            `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-a', 'c-2', 'Dup', 'shared@example.com', 'Karachi')`,
          ),
        ).rejects.toThrow();
        await client.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-b', 'c-b1', 'Bob', 'shared@example.com', 'Karachi')`,
        );

        // Composite FK (org_id, customer_id): org-b cannot create an order pointing to org-a's customer c-1
        await expect(
          client.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ('org-b', 'o-cross', 'c-1', '2025-05-01', 'paid')`,
          ),
        ).rejects.toThrow();

        // Valid order in org-a + CHECK constraints on status & quantity
        await expect(
          client.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ('org-a', 'o-bad', 'c-1', '2025-05-01', 'invalid_status')`,
          ),
        ).rejects.toThrow();

        await client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ('org-a', 'o-1', 'c-1', '2025-05-01', 'paid')`,
        );

        await expect(
          client.query(
            `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ('org-a', 'o-1', 1, 'p-1', 0, 300.00)`,
          ),
        ).rejects.toThrow();

        // ON DELETE RESTRICT protects customer with orders
        await expect(
          client.query(
            `DELETE FROM customers WHERE org_id = 'org-a' AND customer_id = 'c-1'`,
          ),
        ).rejects.toThrow();
      } finally {
        await client.query("SET search_path TO public").catch(() => {});
        await client
          .query(`DROP SCHEMA IF EXISTS "${stgSchema}" CASCADE`)
          .catch(() => {});
        await client
          .query(`DROP SCHEMA IF EXISTS "${pubSchema}" CASCADE`)
          .catch(() => {});
      }
    });
  });
});

describe("Neon sales MCP tools and multi-tenant isolation", () => {
  afterAll(async () => {
    if (createdTestOrgIds.size > 0) {
      await withPgClient(getTestEnv(), (client) =>
        deleteTestOrganizationSalesData(client, [...createdTestOrgIds]),
      );
      createdTestOrgIds.clear();
    }
  });

  it("exposes read-only sales tools without legacy KV notes tools and describes schema without sample rows", async () => {
    const user = await createProvisionedUser("schema");

    const listed = await callMcp(user.accessToken, "tools/list");
    const tools = listed.result?.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    const names = tools.map((t) => t.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
        "list_company_members",
      ]),
    );
    expect(names).not.toContain("create_note");
    expect(names).not.toContain("list_notes");

    for (const toolName of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
    ]) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }

    const schemaRes = await callTool(user.accessToken, "describe_schema");
    expect(schemaRes.result?.isError).not.toBe(true);
    const serialized = JSON.stringify(schemaRes.result?.structuredContent);
    expect(serialized).toContain("customers");
    expect(serialized).toContain("categories");
    expect(serialized).toContain("products");
    expect(serialized).toContain("orders");
    expect(serialized).toContain("order_items");
    expect(serialized).toContain("flat_sales");
    expect(serialized).toContain("unit_price");
    // No sample customer rows or emails leaked in schema inspection
    expect(serialized).not.toContain("nadia@beaconretail.example");
  });

  it("answers all 10 business questions and compares flat vs 3NF designs for a seeded organization", async () => {
    const user = await createProvisionedUser("sales-q");
    createdTestOrgIds.add(user.organizationId);

    const seedSummary = await withPgClient(getTestEnv(), (client) =>
      seedCompanySalesData(client, user.organizationId),
    );
    expect(seedSummary.ordersInserted).toBeGreaterThanOrEqual(20);
    expect(seedSummary.orderItemsInserted).toBeGreaterThanOrEqual(25);

    for (const question of BUSINESS_QUESTIONS) {
      const res = await callTool(user.accessToken, "answer_business_question", {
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
      expect(payload.organizationId).toBe(user.organizationId);
      expect(payload.rows.length).toBeGreaterThan(0);

      if (question === "monthly_revenue") {
        expect(payload.rows).toHaveLength(12);
      }
      if (question === "historical_price_variance") {
        // Confirms unit_price copy differs from current catalog_price for earlier orders
        expect(
          payload.rows.some(
            (r) => r.sold_unit_price !== r.current_catalog_price,
          ),
        ).toBe(true);
      }
    }

    // Reject invalid question names (cannot pass arbitrary SQL or unapproved values)
    const badQuestion = await callTool(
      user.accessToken,
      "answer_business_question",
      { question: "SELECT * FROM customers" },
    );
    expect(
      badQuestion.error !== undefined || badQuestion.result?.isError === true,
    ).toBe(true);

    // Compare flat vs normalized across all aspects
    const anomalies = await callTool(user.accessToken, "compare_designs", {
      aspect: "data_anomalies",
    });
    expect(anomalies.result?.isError).not.toBe(true);
    const anomalyText = JSON.stringify(anomalies.result?.structuredContent);
    expect(anomalyText).toContain("prod-keyboard, prod-mouse");
    expect(anomalyText).toContain("Lahore");
    expect(anomalyText).toContain("Karachi");

    const cityConflicts = await callTool(user.accessToken, "compare_designs", {
      aspect: "customer_city_conflicts",
    });
    expect(cityConflicts.result?.isError).not.toBe(true);
    const conflictRows = (
      cityConflicts.result?.structuredContent as {
        flatDesignResults: Array<{ customer_id: string }>;
      }
    ).flatDesignResults;
    expect(conflictRows.some((r) => r.customer_id === "cust-nadia")).toBe(true);

    for (const aspect of [
      "top_products",
      "revenue_by_category",
      "revenue_by_city",
    ] as const) {
      const cmp = await callTool(user.accessToken, "compare_designs", {
        aspect,
      });
      expect(cmp.result?.isError).not.toBe(true);
      const cmpBody = cmp.result?.structuredContent as {
        aspect: string;
        organizationId: string;
        flatDesignResults: unknown[];
        normalizedDesignResults: unknown[];
      };
      expect(cmpBody.aspect).toBe(aspect);
      expect(cmpBody.organizationId).toBe(user.organizationId);
      expect(cmpBody.flatDesignResults.length).toBeGreaterThan(0);
      expect(cmpBody.normalizedDesignResults.length).toBeGreaterThan(0);
    }
  });

  it("isolates sales queries strictly by verified organizationId in Postgres", async () => {
    const userA = await createProvisionedUser("tenant-a");
    const userB = await createProvisionedUser("tenant-b");
    const unseededUser = await createProvisionedUser("tenant-c");
    createdTestOrgIds.add(userA.organizationId);
    createdTestOrgIds.add(userB.organizationId);

    await withPgClient(getTestEnv(), async (client) => {
      await seedCompanySalesData(client, userA.organizationId);
      await seedCompanySalesData(client, userB.organizationId);
      // Rename User B's top customer strictly inside userB's org_id
      await client.query(
        `UPDATE customers SET name = 'OrgB Exclusive VIP' WHERE org_id = $1 AND customer_id = 'cust-nadia'`,
        [userB.organizationId],
      );
    });

    // Unseeded User C sees 0 rows and cannot read demo-stockroom or Org A/B rows
    const cCustomers = await callTool(
      unseededUser.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    expect(cCustomers.result?.isError).not.toBe(true);
    expect(
      (cCustomers.result?.structuredContent as { rows: unknown[] }).rows,
    ).toHaveLength(0);

    // User A sees Nadia Khan, never OrgB Exclusive VIP
    const aCustomers = await callTool(
      userA.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    const aText = JSON.stringify(aCustomers.result?.structuredContent);
    expect(aText).toContain("Nadia Khan");
    expect(aText).not.toContain("OrgB Exclusive VIP");

    // User B sees OrgB Exclusive VIP
    const bCustomers = await callTool(
      userB.accessToken,
      "answer_business_question",
      { question: "best_customers" },
    );
    expect(JSON.stringify(bCustomers.result?.structuredContent)).toContain(
      "OrgB Exclusive VIP",
    );
  });
});
