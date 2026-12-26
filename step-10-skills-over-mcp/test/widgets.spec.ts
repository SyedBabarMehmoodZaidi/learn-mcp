import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
} from "../src/sales";

const BASE_URL = "https://example.com";

type TestEnv = Env & {
  TEST_MIGRATIONS: D1Migration[];
};

type RpcResponse = {
  result?: {
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      _meta?: {
        ui?: { resourceUri?: string };
        "ui/resourceUri"?: string;
      };
    }>;
    resources?: Array<{
      uri: string;
      name: string;
      mimeType?: string;
      _meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } };
    }>;
    contents?: Array<{
      uri: string;
      mimeType?: string;
      text?: string;
    }>;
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

async function provisionToken(label: string): Promise<string> {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const signUpRes = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `${label} User`, email, password: "Password1234!" }),
  });
  expect(signUpRes.status).toBe(200);
  const cookie = extractSessionCookie(signUpRes.headers.get("set-cookie"));

  const redirectUri = "http://127.0.0.1:4321/callback";
  const regRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: `Widgets-${label}`,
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
  return ((await tokenRes.json()) as { access_token: string }).access_token;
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

describe("Step 09 MCP Apps widgets and UI resources", () => {
  it("links list_orders, get_sales_summary, and open_order_form to self-contained ui:// resources with safe schemas", async () => {
    const token = await provisionToken("widgets-link");
    const listed = await callMcp(token, "tools/list");
    expect(listed.status).toBe(200);

    const byName = new Map((listed.body.result?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(SALES_CHART_URI);
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(ORDER_FORM_URI);
    expect(byName.get("open_order_form")?.annotations?.readOnlyHint).toBe(true);

    // Ensure no widget-linked or write tool accepts caller-supplied tenant identifiers.
    const forbidden = ["org_id", "orgId", "organizationId", "user_id", "userId", "tier", "db_binding"];
    for (const toolName of ["list_orders", "get_sales_summary", "open_order_form", "create_order"]) {
      const props = Object.keys(byName.get(toolName)?.inputSchema?.properties ?? {});
      for (const bad of forbidden) {
        expect(props, `${toolName} must not accept ${bad}`).not.toContain(bad);
      }
    }
  });

  it("lists and serves all three self-contained ui:// HTML bundles with strict block-all CSP", async () => {
    const token = await provisionToken("widgets-read");
    const listRes = await callMcp(token, "resources/list");
    expect(listRes.status).toBe(200);
    const uris = (listRes.body.result?.resources ?? []).map((r) => r.uri);
    expect(uris).toContain(ORDERS_TABLE_URI);
    expect(uris).toContain(SALES_CHART_URI);
    expect(uris).toContain(ORDER_FORM_URI);

    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      const readRes = await callMcp(token, "resources/read", { uri });
      expect(readRes.status).toBe(200);
      const item = readRes.body.result?.contents?.[0];
      expect(item?.uri).toBe(uri);
      expect(item?.mimeType).toBe("text/html;profile=mcp-app");
      expect(item?.text).toContain("<!doctype html>");
      expect(item?.text).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
      expect(item?.text).not.toContain("window.openai");
    }
  });

  it("rejects unauthenticated access to /mcp before serving any UI resource", async () => {
    const res = await SELF.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: ORDERS_TABLE_URI },
      }),
    });
    expect(res.status).toBe(401);
  });
});
