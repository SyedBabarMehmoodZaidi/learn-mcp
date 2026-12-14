import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { signJWT } from "better-auth/plugins";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";

const BASE_URL = "https://example.com";
const createdKeys = new Set<string>();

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
};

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

async function createTestNote(
  user: Pick<TestUser, "accessToken" | "organizationId" | "userId">,
  title: string,
  body: string,
) {
  const response = await callTool(user.accessToken, "create_note", {
    title,
    body,
  });
  expect(response.result?.isError).not.toBe(true);

  const note = response.result?.structuredContent as
    | { id: string; title: string; body: string; createdAt: string }
    | undefined;

  expect(note?.id).toBeDefined();
  createdKeys.add(
    `org:${user.organizationId}:user:${user.userId}:note:${note!.id}`,
  );

  return note!;
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

afterEach(async () => {
  await Promise.all([...createdKeys].map((key) => env.NOTES.delete(key)));
  createdKeys.clear();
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
    expect(await loginRes.text()).toContain("Stockroom Notes MCP");

    const badSigRes = await SELF.fetch(
      `${BASE_URL}/login?client_id=test&sig=tampered&exp=9999999999`,
    );
    expect(badSigRes.status).toBe(400);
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

describe("Authenticated notes tools, resources, and prompts", () => {
  it("creates a note under the required org/user prefix, retrieves, lists, and deletes it", async () => {
    const user = await createProvisionedUser("crud");
    const created = await createTestNote(user, "Sprint Plan", "Ship step 04");

    const expectedKey = `org:${user.organizationId}:user:${user.userId}:note:${created.id}`;
    const rawStored = await env.NOTES.get(expectedKey);
    expect(rawStored).toBeTruthy();

    const fetched = await callTool(user.accessToken, "get_note", {
      id: created.id,
    });
    expect(fetched.result?.structuredContent).toMatchObject({
      id: created.id,
      title: "Sprint Plan",
      body: "Ship step 04",
    });

    const listed = await callTool(user.accessToken, "list_notes", {
      limit: 10,
    });
    const notesList = listed.result?.structuredContent?.notes as Array<{
      id: string;
    }>;
    expect(notesList.some((n) => n.id === created.id)).toBe(true);

    const deleted = await callTool(user.accessToken, "delete_note", {
      id: created.id,
    });
    expect(deleted.result?.structuredContent).toMatchObject({
      id: created.id,
      deleted: true,
    });

    const missing = await callTool(user.accessToken, "get_note", {
      id: created.id,
    });
    expect(missing.result?.isError).toBe(true);
  });

  it("lists and reads note resources for the authenticated user", async () => {
    const user = await createProvisionedUser("resources");
    const note = await createTestNote(
      user,
      "Resource Note",
      "Scoped resource body",
    );

    const listRes = await callMcp(user.accessToken, "resources/list");
    const resources = listRes.result?.resources as
      | Array<{ uri: string }>
      | undefined;
    expect(resources?.some((r) => r.uri === `note://${note.id}`)).toBe(true);

    const readRes = await callMcp(user.accessToken, "resources/read", {
      uri: `note://${note.id}`,
    });
    const contents = readRes.result?.contents as
      | Array<{ uri: string; text?: string }>
      | undefined;
    expect(contents?.[0]?.text).toContain("Resource Note");
    expect(contents?.[0]?.text).toContain("Scoped resource body");
  });

  it("lists and renders summarize_notes prompt with and without tag", async () => {
    const user = await createProvisionedUser("prompts");

    const listRes = await callMcp(user.accessToken, "prompts/list");
    const prompts = listRes.result?.prompts as
      | Array<{ name: string }>
      | undefined;
    expect(prompts?.some((p) => p.name === "summarize_notes")).toBe(true);

    const withoutTag = await callMcp(user.accessToken, "prompts/get", {
      name: "summarize_notes",
    });
    const msgsDefault = withoutTag.result?.messages as Array<{
      content?: { text?: string };
    }>;
    expect(msgsDefault?.[0]?.content?.text).toContain(
      "Summarize all available saved notes.",
    );

    const withTag = await callMcp(user.accessToken, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "security" },
    });
    const msgsTagged = withTag.result?.messages as Array<{
      content?: { text?: string };
    }>;
    expect(msgsTagged?.[0]?.content?.text).toContain("security");
  });
});

describe("Tenant isolation and admin authorization", () => {
  it("prevents User A from reading or deleting User B's notes in the SAME organization", async () => {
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
    const memberUser = {
      userId: memberUserId,
      organizationId: adminUser.organizationId,
      accessToken: memberToken,
    };

    const userANote = await createTestNote(
      adminUser,
      "Admin Private Note",
      "Only User A should read this",
    );

    const listB = await callTool(memberUser.accessToken, "list_notes", {
      limit: 50,
    });
    const notesB = listB.result?.structuredContent?.notes as Array<{
      id: string;
    }>;
    expect(notesB.some((n) => n.id === userANote.id)).toBe(false);

    const getB = await callTool(memberUser.accessToken, "get_note", {
      id: userANote.id,
    });
    expect(getB.result?.isError).toBe(true);

    const deleteB = await callTool(memberUser.accessToken, "delete_note", {
      id: userANote.id,
    });
    expect(deleteB.result?.isError).toBe(true);

    const readResourceB = await callMcp(memberUser.accessToken, "resources/read", {
      uri: `note://${userANote.id}`,
    });
    expect(
      readResourceB.error !== undefined || readResourceB.result?.isError === true,
    ).toBe(true);

    // Confirm a member cannot call admin-only list_company_members.
    const memberAdminAttempt = await callTool(
      memberUser.accessToken,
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

  it("prevents User A from reading User B's notes in a DIFFERENT organization", async () => {
    const userA = await createProvisionedUser("org-a");
    const userB = await createProvisionedUser("org-b");
    expect(userA.organizationId).not.toBe(userB.organizationId);

    const noteA = await createTestNote(
      userA,
      "Org A Secret",
      "Confidential to Org A",
    );

    const getFromB = await callTool(userB.accessToken, "get_note", {
      id: noteA.id,
    });
    expect(getFromB.result?.isError).toBe(true);

    const listFromB = await callTool(userB.accessToken, "list_notes", {
      limit: 50,
    });
    const notesB = listFromB.result?.structuredContent?.notes as Array<{
      id: string;
    }>;
    expect(notesB.some((n) => n.id === noteA.id)).toBe(false);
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
