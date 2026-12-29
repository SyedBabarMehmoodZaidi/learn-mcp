import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import {
  getUserStateStub,
  WRITE_RATE_LIMIT_MAX,
} from "../src/user-state";

const BASE_URL = "https://example.com";

type TestEnv = Env & {
  TEST_MIGRATIONS: D1Migration[];
};

type RpcResponse = {
  result?: {
    isError?: boolean;
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

function getTestEnv(): TestEnv {
  return env as unknown as TestEnv;
}

function extractSessionCookie(header: string | null): string {
  const match = header?.match(/(?:__Secure-)?better-auth\.session_token=[^;]+/);
  if (!match) {
    throw new Error("Missing session cookie");
  }
  return match[0];
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair() {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

async function provisionUser(label: string) {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const signUpRes = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `${label} User`, email, password: "Password1234!" }),
  });
  expect(signUpRes.status).toBe(200);
  const userData = (await signUpRes.json()) as { user: { id: string } };
  const cookie = extractSessionCookie(signUpRes.headers.get("set-cookie"));

  const member = await env.AUTH_DB.prepare(
    `SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1`,
  )
    .bind(userData.user.id)
    .first<{ organizationId: string; role: string }>();
  expect(member).toBeTruthy();

  const redirectUri = "http://127.0.0.1:4321/callback";
  const regRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: `DO-${label}`,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(regRes.status).toBe(201);
  const clientId = ((await regRes.json()) as { client_id: string }).client_id;

  const { verifier, challenge } = await createPkcePair();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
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
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE_URL}/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const accessToken = ((await tokenRes.json()) as { access_token: string }).access_token;

  return {
    userId: userData.user.id,
    orgId: member!.organizationId,
    token: accessToken,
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
  return {
    status: res.status,
    body: JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as RpcResponse,
  };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

describe("Step 11 UserState Durable Object isolation, drafts, and rate limiting", () => {
  it("never shares a UserState object between users with the same userId in different companies", async () => {
    const ctxA = { orgId: `org-a-${crypto.randomUUID().slice(0, 6)}`, userId: "same-user-id" };
    const ctxB = { orgId: `org-b-${crypto.randomUUID().slice(0, 6)}`, userId: "same-user-id" };

    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));

    const stubA = getUserStateStub(env, ctxA);
    const stubB = getUserStateStub(env, ctxB);

    await stubA.addToDraft({ productId: "prod-monitor", quantity: 2, customerId: "cust-a" });
    const draftA = await stubA.viewDraft();
    const draftB = await stubB.viewDraft();

    expect(draftA?.items).toEqual([{ productId: "prod-monitor", quantity: 2 }]);
    expect(draftB).toBeNull();
  });

  it("enforces exactly 20 write calls per minute per user under simultaneous requests", async () => {
    const ctx = {
      orgId: `org-rl-${crypto.randomUUID().slice(0, 6)}`,
      userId: `user-rl-${crypto.randomUUID().slice(0, 6)}`,
    };
    const stub = getUserStateStub(env, ctx);

    const results = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT_MAX + 5 }, () =>
        stub.checkAndConsumeWriteRateLimit(),
      ),
    );
    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);

    expect(allowed.length).toBe(WRITE_RATE_LIMIT_MAX);
    expect(denied.length).toBe(5);
    expect(denied[0]?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("advertises draft tools with safe schemas and supports multi-call draft flow via MCP", async () => {
    const user = await provisionUser("do-draft");
    const listed = await callMcp(user.token, "tools/list");
    expect(listed.status).toBe(200);

    const byName = new Map((listed.body.result?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.get("view_draft")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("add_to_draft")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("clear_draft")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("submit_draft")?.annotations?.readOnlyHint).toBe(false);

    const forbidden = ["org_id", "orgId", "organizationId", "user_id", "userId", "tier", "db_binding"];
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const props = Object.keys(byName.get(name)?.inputSchema?.properties ?? {});
      for (const bad of forbidden) {
        expect(props, `${name} must not accept ${bad}`).not.toContain(bad);
      }
    }

    const add1 = await callMcp(user.token, "tools/call", {
      name: "add_to_draft",
      arguments: { customerId: "cust-nadia", productId: "prod-monitor", quantity: 2 },
    });
    expect(add1.body.result?.isError).not.toBe(true);

    const add2 = await callMcp(user.token, "tools/call", {
      name: "add_to_draft",
      arguments: { productId: "prod-monitor", quantity: 1 },
    });
    expect(add2.body.result?.isError).not.toBe(true);

    const viewed = await callMcp(user.token, "tools/call", {
      name: "view_draft",
      arguments: {},
    });
    expect(viewed.body.result?.structuredContent?.hasDraft).toBe(true);
    expect(
      (viewed.body.result?.structuredContent?.draft as { items: Array<{ productId: string; quantity: number }> })
        .items,
    ).toEqual([{ productId: "prod-monitor", quantity: 3 }]);

    const cleared = await callMcp(user.token, "tools/call", {
      name: "clear_draft",
      arguments: {},
    });
    expect(cleared.body.result?.structuredContent?.cleared).toBe(true);

    const afterClear = await callMcp(user.token, "tools/call", {
      name: "view_draft",
      arguments: {},
    });
    expect(afterClear.body.result?.structuredContent?.hasDraft).toBe(false);
  });

  it("rejects unauthenticated access to draft tools", async () => {
    const res = await SELF.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "view_draft", arguments: {} },
      }),
    });
    expect(res.status).toBe(401);
  });
});
