import { applyD1Migrations } from "cloudflare:test";
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withPgClient, type PostgresEnv } from "../src/db";
import {
  assertValidEmbedding,
  cosineSimilarity,
  createDeterministicEmbedding,
  EMBEDDING_DIMENSIONS,
  embedTexts,
  formatVectorLiteral,
  MAX_POLICY_DOCUMENT_BYTES,
  splitDocumentIntoPassages,
} from "../src/embeddings";
import { COMPANY_POLICIES, SAMPLE_PRODUCT_DESCRIPTIONS } from "../src/policies";
import { runRetrievalEvaluation, type RetrievalEvalCase } from "../evals/run-retrieval";
import evalCasesJson from "../evals/retrieval.json";
import { embedCompanyPoliciesAndProducts } from "../db/embed";

const BASE_URL = "https://example.com";

type RpcResponse = {
  result?: {
    isError?: boolean;
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
      annotations?: {
        readOnlyHint?: boolean;
        idempotentHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

type TestEnv = Env & {
  TEST_MIGRATIONS: D1Migration[];
  SALES_MIGRATIONS: Array<{ name: string; sql: string }>;
  DATABASE_URL?: string;
  APP_DATABASE_URL?: string;
};

function getTestEnv(): TestEnv {
  return env as unknown as TestEnv;
}

function hasRealPostgres(): boolean {
  const testEnv = getTestEnv();
  return Boolean(testEnv.DATABASE_URL?.trim() && testEnv.APP_DATABASE_URL?.trim());
}

function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error("Missing set-cookie header");
  }
  const match = setCookieHeader.match(/(?:__Secure-)?better-auth\.session_token=[^;]+/);
  if (!match) {
    throw new Error("Session cookie not found");
  }
  return match[0];
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair() {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

async function provisionUser(label: string) {
  const unique = crypto.randomUUID().slice(0, 8);
  const email = `${label}-${unique}@example.com`;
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
      client_name: `Retrieval-${label}`,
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
    role: member!.role,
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
  const raw = dataLine ? dataLine.slice(5).trim() : text;
  let body: RpcResponse = {};
  if (raw) {
    try {
      body = JSON.parse(raw) as RpcResponse;
    } catch {
      body = { error: { code: res.status, message: raw } };
    }
  }
  return { status: res.status, body };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

describe("Embeddings, passage splitting, and 0007 pgvector migration audit", () => {
  it("splits policy documents into one passage per rule with 1-based line numbers", () => {
    const passages = splitDocumentIntoPassages(COMPANY_POLICIES[0].documents[0].content);
    expect(passages.length).toBe(4);
    expect(passages[0]).toMatchObject({ line: 2 });
    expect(passages[0].content).toContain("10% discount");
    expect(passages[3].line).toBe(5);
  });

  it("enforces exact 1024-dim finite vectors and fails loudly on mismatch", async () => {
    const vec = createDeterministicEmbedding("standard discount limit");
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(formatVectorLiteral(vec).startsWith("[")).toBe(true);

    expect(() => assertValidEmbedding(new Array(768).fill(0))).toThrow("dimension mismatch");
    expect(() => assertValidEmbedding(new Array(1024).fill(Number.NaN))).toThrow("non-finite");

    // Mock AI binding returning wrong dimension must throw loudly.
    await expect(
      embedTexts(["test"], {
        AI: {
          run: async () => ({ data: [new Array(512).fill(0.1)] }),
        },
      }),
    ).rejects.toThrow("dimension mismatch");

    // Semantically related queries score higher than unrelated text.
    const rule = createDeterministicEmbedding(
      "Standard sales reps may offer up to a 10% discount without manager approval.",
    );
    const relevant = createDeterministicEmbedding("What discount can a sales rep give?");
    const unrelated = createDeterministicEmbedding("chocolate sourdough croissant recipe");
    expect(cosineSimilarity(rule, relevant)).toBeGreaterThan(
      cosineSimilarity(rule, unrelated),
    );
  });

  it("verifies 0007_pgvector_policies.sql enables pgvector, vector(1024), FORCE RLS, HNSW, and revokes TRUNCATE", () => {
    const migration = getTestEnv().SALES_MIGRATIONS.find(
      (m) => m.name === "0007_pgvector_policies.sql",
    );
    expect(migration).toBeDefined();
    const sql = migration!.sql;
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(sql).toContain("vector(1024)");
    expect(sql).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(sql).toContain("ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE TRUNCATE ON policy_documents, policy_passages");
    expect(sql).toContain("current_setting('app.tenant_id', true)");
  });
});

describe("MCP retrieval tool schemas, annotations, and admin guardrails", () => {
  it("advertises search_sales_policy, find_products, and add_policy_document with safe schemas and annotations", async () => {
    const user = await provisionUser("ret-schema");
    const listed = await callMcp(user.token, "tools/list");
    expect(listed.status).toBe(200);
    const tools = listed.body.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.get("search_sales_policy")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("find_products")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("add_policy_document")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("add_policy_document")?.annotations?.destructiveHint).toBe(true);

    const forbidden = ["org_id", "orgId", "organizationId", "user_id", "userId", "tier", "db_binding"];
    for (const name of ["search_sales_policy", "find_products", "add_policy_document"]) {
      const props = Object.keys(byName.get(name)?.inputSchema?.properties ?? {});
      for (const bad of forbidden) {
        expect(props, `${name} must not accept ${bad}`).not.toContain(bad);
      }
    }
  });

  it("denies add_policy_document to non-admins and rejects oversized documents", async () => {
    const user = await provisionUser("ret-admin");

    // Oversized document rejected cleanly before hitting Postgres or AI.
    const huge = await callMcp(user.token, "tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "big-doc",
        title: "Too Big",
        content: "x".repeat(MAX_POLICY_DOCUMENT_BYTES + 10),
      },
    });
    expect(huge.body.result?.isError).toBe(true);
    expect(huge.body.result?.content?.[0]?.text).toContain("too large");

    // Demote user to member -> add_policy_document must be denied immediately.
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?`)
      .bind(user.userId, user.orgId)
      .run();

    const denied = await callMcp(user.token, "tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "discounts",
        title: "Discount Policy",
        content: "1. Reps may offer 5% off.",
      },
    });
    expect(denied.body.result?.isError).toBe(true);
    expect(denied.body.result?.content?.[0]?.text).toContain("Admin access required");
  });
});

describe("12-question retrieval evaluation (deterministic CI mode)", () => {
  it("passes found-in-top-3 (10/10) and abstentions (2/2) across both companies", async () => {
    const summary = await runRetrievalEvaluation(evalCasesJson as RetrievalEvalCase[], {
      EMBEDDER_MODE: "deterministic",
    });
    expect(summary.totalCases).toBe(12);
    expect(summary.answerableFoundInTop3).toBe(summary.answerableTotal);
    expect(summary.abstainCorrect).toBe(summary.abstainTotal);
  });
});

describe.runIf(hasRealPostgres())("Real Postgres pgvector tenant isolation under stockroom_app", () => {
  it("isolates policy_passages and embedded catalog products under FORCE RLS and is idempotent", async () => {
    const testEnv = getTestEnv();
    const orgA = `test-pgv-a-${crypto.randomUUID().slice(0, 8)}`;
    const orgB = `test-pgv-b-${crypto.randomUUID().slice(0, 8)}`;
    const ownerEnv: PostgresEnv = { DATABASE_URL: testEnv.DATABASE_URL };
    const appEnv: PostgresEnv = {
      HYPERDRIVE: { connectionString: testEnv.APP_DATABASE_URL! } as Hyperdrive,
    };
    const embedEnv = { EMBEDDER_MODE: "deterministic" };

    await withPgClient(ownerEnv, async (client) => {
      const firstA = await embedCompanyPoliciesAndProducts(client, orgA, COMPANY_POLICIES[0], embedEnv);
      const secondA = await embedCompanyPoliciesAndProducts(client, orgA, COMPANY_POLICIES[0], embedEnv);
      const firstB = await embedCompanyPoliciesAndProducts(client, orgB, COMPANY_POLICIES[1], embedEnv);

      expect(firstA.productsEmbedded).toBe(SAMPLE_PRODUCT_DESCRIPTIONS.length);
      expect(secondA.productsEmbedded).toBe(SAMPLE_PRODUCT_DESCRIPTIONS.length);
      expect(firstB.productsEmbedded).toBe(SAMPLE_PRODUCT_DESCRIPTIONS.length);
    });

    try {
      const [queryVec] = await embedTexts(
        ["What is the maximum discount a sales rep can offer without approval?"],
        embedEnv,
      );
      const vectorLiteral = formatVectorLiteral(queryVec);
      const [productQueryVec] = await embedTexts(
        ["ergonomic mesh chair for office desk"],
        embedEnv,
      );
      const productVectorLiteral = formatVectorLiteral(productQueryVec);

      await withPgClient(appEnv, async (client) => {
        await client.query("BEGIN");
        try {
          // Deliberately omit WHERE org_id to prove FORCE RLS enforces isolation.
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgA]);
          const resA = await client.query<{ org_id: string; content: string }>(
            `SELECT org_id, content
             FROM policy_passages
             ORDER BY embedding <=> $1::vector ASC
             LIMIT 3`,
            [vectorLiteral],
          );
          expect(resA.rows.length).toBe(3);
          expect(resA.rows.every((r) => r.org_id === orgA)).toBe(true);
          expect(resA.rows.some((r) => r.content.includes("10%"))).toBe(true);
          expect(resA.rows.some((r) => r.content.includes("25%"))).toBe(false);

          const productsA = await client.query<{ org_id: string; sku: string; has_vec: boolean }>(
            `SELECT org_id, sku, (description_embedding IS NOT NULL) AS has_vec
             FROM products
             ORDER BY description_embedding <=> $1::vector ASC`,
            [productVectorLiteral],
          );
          expect(productsA.rows.length).toBe(SAMPLE_PRODUCT_DESCRIPTIONS.length);
          expect(productsA.rows.every((r) => r.org_id === orgA && r.has_vec)).toBe(true);
          expect(productsA.rows[0]?.sku).toBe("SKU-CHAIR");

          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgB]);
          const resB = await client.query<{ org_id: string; content: string }>(
            `SELECT org_id, content
             FROM policy_passages
             ORDER BY embedding <=> $1::vector ASC
             LIMIT 3`,
            [vectorLiteral],
          );
          expect(resB.rows.length).toBe(3);
          expect(resB.rows.every((r) => r.org_id === orgB)).toBe(true);
          expect(resB.rows.some((r) => r.content.includes("25%"))).toBe(true);
          expect(resB.rows.some((r) => r.content.includes("10%"))).toBe(false);

          const productsB = await client.query<{ org_id: string; sku: string; has_vec: boolean }>(
            `SELECT org_id, sku, (description_embedding IS NOT NULL) AS has_vec
             FROM products
             ORDER BY description_embedding <=> $1::vector ASC`,
            [productVectorLiteral],
          );
          expect(productsB.rows.length).toBe(SAMPLE_PRODUCT_DESCRIPTIONS.length);
          expect(productsB.rows.every((r) => r.org_id === orgB && r.has_vec)).toBe(true);
        } finally {
          await client.query("ROLLBACK").catch(() => {});
        }
      });
    } finally {
      await withPgClient(ownerEnv, async (client) => {
        await client.query("BEGIN");
        try {
          for (const orgId of [orgA, orgB]) {
            await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
            await client.query(`DELETE FROM policy_passages WHERE org_id = $1`, [orgId]);
            await client.query(`DELETE FROM policy_documents WHERE org_id = $1`, [orgId]);
            await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
            await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
          }
          await client.query("COMMIT");
        } catch {
          await client.query("ROLLBACK").catch(() => {});
        }
      });
    }
  });
});
