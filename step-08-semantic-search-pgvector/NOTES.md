# Step 08 — Notes (`NOTES.md`)

Live MCP URL: `https://learn-mcp-step-08.babar-learn-mcp.workers.dev/mcp`

## Summary

Extends the Step 07 multi-tenant sales MCP server with semantic search powered by `pgvector` on Neon and `@cf/baai/bge-m3` embeddings (1,024 dimensions) on Cloudflare Workers AI.

- **Migration (`db/migrations/0007_pgvector_policies.sql`):** Enables the `vector` extension, creates `policy_documents` and `policy_passages` with `embedding vector(1024)`, adds `description` and `description_embedding vector(1024)` to products, enforces `FORCE ROW LEVEL SECURITY` using `current_setting('app.tenant_id', true)`, revokes `TRUNCATE`, grants required DML permissions to `stockroom_app`, and creates HNSW cosine indexes.
- **Embeddings (`src/embeddings.ts`):** Uses `@cf/baai/bge-m3` through the Cloudflare Workers AI binding and `WORKERS_AI_API_TOKEN` for CLI scripts. Validates that every vector contains exactly 1,024 finite numbers. Supports deterministic mode for network-free tests and CI.
- **Tools (`src/retrieval.ts`):**
  - `search_sales_policy` (read-only): Returns up to three relevant policy passages with document and line citations, or `abstained: true` when the similarity is below the configured threshold.
  - `find_products` (read-only): Searches product descriptions semantically within the authenticated tenant.
  - `add_policy_document` (admin-only): Rechecks the administrator's live D1 membership, validates document size and passage limits, creates embeddings, and replaces the previous document version transactionally.
- **Retrieval evaluation (`evals/retrieval.json`, `evals/run-retrieval.ts`):** Includes 12 questions, six per company: five answerable questions and one expected abstention per company. Run using `npm run eval:retrieval`.
- **Product catalog:** Successfully seeded eight products, including descriptions and embeddings, for each of the two test organizations (16 product records in total).

## Storage, HNSW Index & Cost Notes

- **Why the same model on both sides:** Meaningful cosine similarity requires query and stored passage embeddings to use the same model and vector space: `@cf/baai/bge-m3`, 1,024 dimensions.
- **HNSW and EXPLAIN:** For small datasets, PostgreSQL may prefer an exact sequential scan over the HNSW index. As the number of passages grows, HNSW can accelerate approximate nearest-neighbor searches using `vector_cosine_ops`.
- **Storage estimate:** 1,000 vectors × 1,024 dimensions × 4 bytes is approximately 4 MB of raw vector data, excluding index and row overhead.
- **Workers AI:** Actual embedding and retrieval evaluation was performed using Cloudflare Workers AI.

## Eval Results

- **Real Workers AI (`@cf/baai/bge-m3`, threshold `0.55`):**
  - Answerable questions found in top three: **10/10**.
  - Every answerable question ranked first.
  - Lowest answerable top similarity: `b1 = 0.6552`.
  - Correct off-topic abstentions: **2/2**.
  - Highest off-topic similarity: `a6 = 0.3058`; `b6 = 0.2513`.
- **Deterministic CI mode (threshold `0.25`):**
  - Answerable questions found in top three: **10/10**.
  - Correct abstentions: **2/2**.

## Verification Results

- `npm.cmd run typecheck`: Passed, zero TypeScript errors.
- `npm.cmd run build`: Passed.
- `npx.cmd vitest run --no-file-parallelism`: **35/35 tests passed**.
  - `test/server.spec.ts`: 20/20.
  - `test/tenancy/isolation.spec.ts`: 8/8.
  - `test/retrieval.spec.ts`: 7/7.
- Verified tenant isolation using PostgreSQL `FORCE ROW LEVEL SECURITY` under the `stockroom_app` role.
- Verified that tenant isolation still works when an application query omits its explicit `org_id` filter.
- Verified idempotent product seeding and embedding for all eight catalog SKUs in both organizations.

## Live Deployment

- Worker: `https://learn-mcp-step-08.babar-learn-mcp.workers.dev`
- MCP endpoint: `https://learn-mcp-step-08.babar-learn-mcp.workers.dev/mcp`
- Unauthenticated MCP requests correctly return HTTP 401.
- OAuth discovery endpoints and login page were verified successfully.

## Screenshots

- `chatgpt.png` — ChatGPT MCP connector integration.
- `chatgpt1.png` — ChatGPT product search.
- `chatgpt2.png` — ChatGPT semantic product relevance test.
- `claude.png` — Pending; Claude integration screenshot has not yet been captured.

## Defence Video

- Status: Pending recording.
- Video link: To be added after recording.

## Reflection

- **What I learned:** I learned how to build a multi-tenant semantic search system using PostgreSQL, pgvector, Cloudflare Workers AI, embeddings, and MCP tools. I also learned how database transactions and FORCE ROW LEVEL SECURITY help protect tenant data.

- **What was hard and how I got past it:** Configuring Neon databases, Cloudflare Hyperdrive, Workers AI authentication, and real product embeddings was challenging. I resolved these issues by troubleshooting configuration problems, testing each component separately, and verifying the final implementation with automated tests.

- **What I will learn next on my own:** I plan to explore hybrid search, improve semantic relevance, learn more about vector database performance, and study production monitoring and scaling.

## Completion Status

- Implementation: Complete.
- Real Workers AI evaluation: Passed.
- Product embedding for both organizations: Verified.
- Automated tests: 35/35 passed.
- Production deployment: Successful.
- Claude screenshot: Pending.
- Defence video: Pending.