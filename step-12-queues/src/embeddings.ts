export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_POLICY_SIMILARITY_THRESHOLD = 0.55;
export const DEFAULT_DETERMINISTIC_SIMILARITY_THRESHOLD = 0.25;
export const MAX_POLICY_DOCUMENT_BYTES = 32_768;
export const MAX_POLICY_PASSAGES = 100;

export type EmbedEnv = {
  AI?: {
    run(model: string, input: { text: string[] }): Promise<unknown>;
  };
  EMBEDDER_MODE?: string;
  WORKERS_AI_ACCOUNT_ID?: string;
  WORKERS_AI_API_TOKEN?: string;
};

export type Passage = {
  line: number;
  content: string;
};

/**
 * Splits a policy document into one passage per rule/line, preserving the
 * original 1-based line number so every search hit cites an exact line.
 */
export function splitDocumentIntoPassages(markdown: string): Passage[] {
  const lines = markdown.split(/\r?\n/);
  const passages: Passage[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx]?.trim() ?? "";
    if (!raw || raw.startsWith("#")) {
      continue;
    }
    passages.push({
      line: idx + 1,
      content: raw,
    });
  }

  return passages;
}

/**
 * Validates that an embedding vector has the exact expected dimensions (1024)
 * and contains only finite numbers.
 */
export function assertValidEmbedding(
  vector: unknown,
  expectedDimensions = EMBEDDING_DIMENSIONS,
): number[] {
  if (!Array.isArray(vector)) {
    throw new Error("Embedding must be an array of numbers.");
  }
  if (vector.length !== expectedDimensions) {
    throw new Error(
      `Embedding dimension mismatch: expected ${expectedDimensions}, received ${vector.length}.`,
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== "number" || !Number.isFinite(vector[i])) {
      throw new Error(`Embedding contains non-finite value at index ${i}.`);
    }
  }
  return vector as number[];
}

/**
 * Formats a validated 1024-dim vector as a pgvector literal string: '[0.1,0.2,...]'.
 */
export function formatVectorLiteral(vector: number[]): string {
  const validated = assertValidEmbedding(vector);
  return `[${validated.join(",")}]`;
}

/**
 * Computes cosine similarity in [-1, 1] between two equal-length vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error("Vectors must have equal non-zero lengths.");
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Concept buckets give the deterministic CI embedder predictable semantic overlap
// for synonym phrasing without any network call or external API.
const CONCEPT_GROUPS: Record<string, string[]> = {
  discount: [
    "discount",
    "discounts",
    "markdown",
    "price-cut",
    "off",
    "percent",
    "rebate",
    "promo",
    "promotion",
    "bargain",
    "concession",
    "maximum",
    "limit",
    "approval",
  ],
  returns: [
    "return",
    "returns",
    "refund",
    "refunds",
    "opened",
    "open",
    "unopened",
    "restocking",
    "damaged",
    "defective",
    "exchange",
    "rma",
    "window",
    "days",
  ],
  credit: [
    "credit",
    "net",
    "terms",
    "invoice",
    "invoices",
    "payment",
    "overdue",
    "late",
    "fee",
    "po",
    "purchase",
    "balance",
    "billing",
    "due",
  ],
  warranty: [
    "warranty",
    "warranties",
    "guarantee",
    "defect",
    "repair",
    "replacement",
    "coverage",
    "months",
    "year",
  ],
  coldchain: [
    "cold",
    "chilled",
    "refrigerated",
    "freezer",
    "frozen",
    "vaccine",
    "vaccines",
    "cooler",
    "insulated",
    "thermal",
    "temperature",
    "celsius",
    "storage",
    "chain",
  ],
  shipping: [
    "shipping",
    "delivery",
    "dispatch",
    "freight",
    "express",
    "overnight",
    "carrier",
    "transit",
    "expedited",
  ],
  bulk: [
    "bulk",
    "wholesale",
    "volume",
    "pallet",
    "pallets",
    "case",
    "cases",
    "quantity",
    "tier",
    "order",
  ],
  manager: [
    "manager",
    "director",
    "finance",
    "executive",
    "vp",
    "escalate",
    "escalation",
    "override",
    "signoff",
  ],
};

function fnv1aHash(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%$-]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1);
}

/**
 * Deterministic, network-free 1024-dim embedder for unit tests and CI.
 * Always produces a unit-normalized vector of length 1024.
 */
export function createDeterministicEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);

  if (tokens.length === 0) {
    vec[0] = 1;
    return vec;
  }

  for (const token of tokens) {
    // Direct hashed token feature (indices 128..1023)
    const idx = 128 + (fnv1aHash(token) % (EMBEDDING_DIMENSIONS - 128));
    const sign = (fnv1aHash(`s:${token}`) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 1.0;

    // Concept bucket feature (indices 0..127)
    for (const [concept, words] of Object.entries(CONCEPT_GROUPS)) {
      if (words.includes(token)) {
        const cIdx = fnv1aHash(`c:${concept}`) % 128;
        vec[cIdx] += 2.2;
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < vec.length; i += 1) {
    norm += vec[i] * vec[i];
  }
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] *= scale;
  }
  return vec;
}

function extractVectorsFromAiResponse(raw: unknown, expectedCount: number): number[][] {
  const data = (raw as { data?: unknown })?.data;
  if (!Array.isArray(data)) {
    throw new Error("Workers AI embedding response did not include a data array.");
  }
  if (data.length !== expectedCount) {
    throw new Error(
      `Workers AI returned ${data.length} embeddings for ${expectedCount} input texts.`,
    );
  }
  return data.map((entry) => assertValidEmbedding(entry, EMBEDDING_DIMENSIONS));
}

export function isDeterministicMode(env: EmbedEnv): boolean {
  return env.EMBEDDER_MODE?.trim().toLowerCase() === "deterministic";
}

export function getSimilarityThreshold(env: EmbedEnv & { POLICY_SIMILARITY_THRESHOLD?: string }): number {
  const raw = env.POLICY_SIMILARITY_THRESHOLD?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) {
      return parsed;
    }
  }
  return isDeterministicMode(env)
    ? DEFAULT_DETERMINISTIC_SIMILARITY_THRESHOLD
    : DEFAULT_POLICY_SIMILARITY_THRESHOLD;
}

/**
 * Embeds one or more texts using the same model (@cf/baai/bge-m3, 1024 dims)
 * or the deterministic test embedder when EMBEDDER_MODE=deterministic.
 * Fails loudly if any returned vector does not have exactly 1024 finite numbers.
 */
export async function embedTexts(
  texts: string[],
  env: EmbedEnv,
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (isDeterministicMode(env)) {
    return texts.map((t) => assertValidEmbedding(createDeterministicEmbedding(t)));
  }

  if (env.AI) {
    const response = await env.AI.run(EMBEDDING_MODEL, { text: texts });
    return extractVectorsFromAiResponse(response, texts.length);
  }

  // CLI fallback using explicit WORKERS_AI_API_TOKEN (never CLOUDFLARE_API_TOKEN).
  const accountId = env.WORKERS_AI_ACCOUNT_ID?.trim();
  const apiToken = env.WORKERS_AI_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new Error(
      "Embeddings are not configured: bind AI in cloudflare.config.ts, set EMBEDDER_MODE=deterministic for local tests, or set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN for CLI scripts.",
    );
  }

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });

  if (!res.ok) {
    throw new Error(`Workers AI REST request failed with HTTP ${res.status}.`);
  }

  const payload = (await res.json()) as { success?: boolean; result?: unknown };
  if (!payload.success) {
    throw new Error("Workers AI REST response indicated failure.");
  }

  return extractVectorsFromAiResponse(payload.result, texts.length);
}
