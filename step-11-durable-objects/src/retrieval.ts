import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  forTenant,
  sanitizePostgresErrorMessage,
  type PostgresEnv,
} from "./db";
import {
  embedTexts,
  formatVectorLiteral,
  getSimilarityThreshold,
  MAX_POLICY_DOCUMENT_BYTES,
  MAX_POLICY_PASSAGES,
  splitDocumentIntoPassages,
  type EmbedEnv,
} from "./embeddings";
import { getMembership, hasAdminRole, type TenantContext } from "./tenant";

import { enforceWriteRateLimit, type UserStateEnv } from "./user-state";

export type RetrievalEnv = PostgresEnv &
  EmbedEnv &
  UserStateEnv & {
    AUTH_DB: D1Database;
    POLICY_SIMILARITY_THRESHOLD?: string;
  };

const ABSTAIN_MESSAGE =
  "No policy passage met the minimum similarity threshold. Tell the user plainly that the company's sales policies do not cover this question, and do not guess or answer from general knowledge.";

const DocumentIdSchema = z
  .string()
  .trim()
  .min(1, "Provide a document ID.")
  .max(64, "Document ID must be 64 characters or fewer.")
  .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Use only letters, numbers, hyphens, or underscores.");

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function successResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

export function registerRetrievalTools(
  server: McpServer,
  env: RetrievalEnv,
  context: TenantContext,
): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search your currently authorized company's sales policy documents by meaning (pgvector + bge-m3). Returns up to 3 matching passages with document_id, line number, and similarity score. Always cite the document and line for every claim. If abstained is true, tell the user plainly that the company's policies do not cover the question.",
      inputSchema: z.object({
        question: z
          .string()
          .trim()
          .min(2, "Provide a policy question to search.")
          .max(500, "Question must be 500 characters or fewer."),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        threshold: z.number(),
        message: z.string().optional(),
        passages: z.array(
          z.object({
            documentId: z.string(),
            title: z.string(),
            line: z.number().int(),
            content: z.string(),
            similarity: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ question }) => {
      try {
        const [queryVector] = await embedTexts([question], env);
        const vectorLiteral = formatVectorLiteral(queryVector);
        const threshold = getSimilarityThreshold(env);

        const rows = await forTenant(env, context, async (client) => {
          const res = await client.query<{
            document_id: string;
            title: string;
            line: number;
            content: string;
            similarity: string;
          }>(
            `SELECT
               p.document_id,
               d.title,
               p.line,
               p.content,
               (1 - (p.embedding <=> $2::vector))::text AS similarity
             FROM policy_passages p
             INNER JOIN policy_documents d
               ON d.org_id = p.org_id
              AND d.document_id = p.document_id
             WHERE p.org_id = $1
             ORDER BY p.embedding <=> $2::vector ASC
             LIMIT 3`,
            [context.orgId, vectorLiteral],
          );
          return res.rows;
        });

        const passages = rows
          .map((row) => ({
            documentId: row.document_id,
            title: row.title,
            line: row.line,
            content: row.content,
            similarity: Number(Number(row.similarity).toFixed(4)),
          }))
          .filter((p) => Number.isFinite(p.similarity));

        const topSimilarity = passages[0]?.similarity ?? -1;
        if (passages.length === 0 || topSimilarity < threshold) {
          const payload = {
            abstained: true,
            threshold,
            message: ABSTAIN_MESSAGE,
            passages: [],
          };
          return successResult(ABSTAIN_MESSAGE, payload);
        }

        const filtered = passages.filter((p) => p.similarity >= threshold);
        const payload = {
          abstained: false,
          threshold,
          passages: filtered,
        };
        const summary = filtered
          .map(
            (p) =>
              `[${p.documentId} line ${p.line}] (similarity ${p.similarity}): ${p.content}`,
          )
          .join("\n");
        return successResult(summary, payload);
      } catch (err) {
        return errorResult(
          `Unable to search sales policies: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning",
      description:
        "Find products in your currently authorized company's catalog by meaning using embedded product descriptions (pgvector + bge-m3). Cite the returned SKU and product name when answering.",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(2, "Provide a product description or use case.")
          .max(300, "Query must be 300 characters or fewer."),
        limit: z.number().int().min(1).max(10).optional().default(5),
      }),
      outputSchema: z.object({
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            description: z.string(),
            catalogPrice: z.number(),
            similarity: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const [queryVector] = await embedTexts([query], env);
        const vectorLiteral = formatVectorLiteral(queryVector);
        const safeLimit = limit ?? 5;

        const rows = await forTenant(env, context, async (client) => {
          const res = await client.query<{
            product_id: string;
            sku: string;
            name: string;
            description: string;
            catalog_price: string;
            similarity: string;
          }>(
            `SELECT
               product_id,
               sku,
               name,
               COALESCE(description, name) AS description,
               catalog_price::text AS catalog_price,
               (1 - (description_embedding <=> $2::vector))::text AS similarity
             FROM products
             WHERE org_id = $1
               AND description_embedding IS NOT NULL
             ORDER BY description_embedding <=> $2::vector ASC
             LIMIT $3`,
            [context.orgId, vectorLiteral, safeLimit],
          );
          return res.rows;
        });

        const products = rows.map((row) => ({
          productId: row.product_id,
          sku: row.sku,
          name: row.name,
          description: row.description,
          catalogPrice: Number(row.catalog_price),
          similarity: Number(Number(row.similarity).toFixed(4)),
        }));

        const payload = { products };
        const text =
          products.length === 0
            ? "No embedded products found for this company."
            : products
                .map(
                  (p) =>
                    `${p.sku} — ${p.name} ($${p.catalogPrice.toFixed(2)}, similarity ${p.similarity}): ${p.description}`,
                )
                .join("\n");
        return successResult(text, payload);
      } catch (err) {
        return errorResult(
          `Unable to find products: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or Replace Policy Document",
      description:
        "Upload a sales policy document (one rule per line), embed each passage using @cf/baai/bge-m3, and atomically replace any previous version for your currently authorized company. Admin access required.",
      inputSchema: z.object({
        documentId: DocumentIdSchema,
        title: z.string().trim().min(2).max(120),
        sourceFilename: z.string().trim().min(1).max(120).optional(),
        content: z.string().min(1, "Document content cannot be empty."),
      }),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        passagesStored: z.number().int(),
        replacedExisting: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: true,
      },
    },
    async ({ documentId, title, sourceFilename, content }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      // Re-verify live membership and admin role from D1 before writing.
      const liveMembership = await getMembership(
        env.AUTH_DB,
        context.userId,
        context.orgId,
      );
      if (!liveMembership || !hasAdminRole(liveMembership.role)) {
        return errorResult(
          "Forbidden (403): Admin access required to upload policy documents.",
        );
      }

      const byteLength = new TextEncoder().encode(content).byteLength;
      if (byteLength > MAX_POLICY_DOCUMENT_BYTES) {
        return errorResult(
          `Policy document is too large (${byteLength} bytes). Maximum allowed size is ${MAX_POLICY_DOCUMENT_BYTES} bytes.`,
        );
      }

      const passages = splitDocumentIntoPassages(content);
      if (passages.length === 0) {
        return errorResult(
          "No searchable policy rules found. Put one rule per non-heading line.",
        );
      }
      if (passages.length > MAX_POLICY_PASSAGES) {
        return errorResult(
          `Policy document has too many passages (${passages.length}). Maximum allowed is ${MAX_POLICY_PASSAGES}.`,
        );
      }

      try {
        const vectors = await embedTexts(
          passages.map((p) => p.content),
          env,
        );
        const filename = sourceFilename?.trim() || `${documentId}.md`;

        const replacedExisting = await forTenant(env, context, async (client) => {
          const existingRes = await client.query<{ exists: boolean }>(
            `SELECT EXISTS(
               SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = $2
             ) AS exists`,
            [context.orgId, documentId],
          );
          const existed = Boolean(existingRes.rows[0]?.exists);

          await client.query(
            `INSERT INTO policy_documents (org_id, document_id, title, source_filename, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (org_id, document_id) DO UPDATE SET
               title = EXCLUDED.title,
               source_filename = EXCLUDED.source_filename,
               updated_at = NOW()`,
            [context.orgId, documentId, title, filename],
          );

          await client.query(
            `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
            [context.orgId, documentId],
          );

          for (let i = 0; i < passages.length; i += 1) {
            await client.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
               VALUES ($1, $2, $3, $4, $5::vector)`,
              [
                context.orgId,
                documentId,
                passages[i].line,
                passages[i].content,
                formatVectorLiteral(vectors[i]),
              ],
            );
          }

          return existed;
        });

        const payload = {
          documentId,
          title,
          passagesStored: passages.length,
          replacedExisting,
        };
        return successResult(
          `Stored policy document "${documentId}" with ${passages.length} passages (replacedExisting: ${replacedExisting}).`,
          payload,
        );
      } catch (err) {
        return errorResult(
          `Unable to store policy document: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );
}
