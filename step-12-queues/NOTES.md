# Step 12 — Notes (`NOTES.md`)

Live MCP URL: *(pending resource provisioning and deployment)*

## Architecture & Cloudflare Queues Design

Extends the Step 11 multi-tenant sales MCP server with **Cloudflare Queues** for background bulk CSV order imports while keeping `/mcp` stateless (`createMcpHandler`):

- **Queues (`cloudflare.config.ts`):**
  - Producer binding: `ORDER_IMPORTS_QUEUE` → `learn-mcp-step-12-order-imports`
  - Consumer trigger (main): `learn-mcp-step-12-order-imports` (`maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 3`, `deadLetterQueue: "learn-mcp-step-12-order-imports-dlq"`)
  - Consumer trigger (DLQ): `learn-mcp-step-12-order-imports-dlq` (`maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 1`) — marks exhausted rows failed so imports finish instead of hanging for 4 days.
- **Database Migration (`db/migrations/0010_order_imports.sql`):**
  - Adds `imports`, `import_row_errors`, and `import_row_results` tables under `FORCE ROW LEVEL SECURITY` (`USING` / `WITH CHECK` on `current_setting('app.tenant_id', true)`), granted to `stockroom_app` without `TRUNCATE`.
  - Adds nullable `orders.import_id` and `orders.import_row_number` with a unique partial index `(org_id, import_id, import_row_number)` so at-least-once delivery never creates duplicate orders.
- **MCP Tools (`src/imports.ts`):**
  - `bulk_import_orders` (write, rate-limited): validates CSV header (`customer_id,product_id,quantity,order_date,status`), enforces size/row limits (`100 KB` / `500` rows), inserts an `imports` row via `forTenant`, splits rows into batches of **50**, wraps every message in `TenantEnvelope` (`orgId`, `userId`, `requestId`), sends to `ORDER_IMPORTS_QUEUE`, and returns `importId` immediately.
  - `get_import_status` (read-only): returns rows done, rows failed (capped summary with reasons), `refusedReason`, and `finished` for the signed-in user's imports in their current company.
- **Safe Consumer & Authority at Run Time:**
  - `processOrderImportMessage` re-checks D1 membership, role, and tenant routing before writing any rows. If the user was removed or demoted mid-import, it marks the import `refused` with a reason and stops.
  - Per-row validation errors are recorded in `import_row_errors` without retrying bad data; only transient Postgres errors call `message.retry()`.
  - Every message is acknowledged individually so one bad message never forces healthy messages to redeliver.

## Looking Ahead: File Uploads

In this step, CSV text travels inside the tool argument (passing through the model's context), so it is capped at **100 KB / 500 rows**. Once clients support the experimental MCP **File Uploads** extension, `bulk_import_orders` can return a pre-signed upload target (for example, Cloudflare R2 under an `org:<orgId>:` key) so clients upload large CSV files directly over HTTPS without passing file bytes through model context.

## Compatibility Date Deviation

- **Configured:** `compatibilityDate: "2026-12-21"` in `cloudflare.config.ts`.
- **Reason:** Installed `workerd@1.20261208.1` supports compatibility dates up to `2026-12-21` only; newer dates prevent local `@cloudflare/vitest-plugin` tests from starting.

## Pending Dedicated Step 12 Resources

- D1 database: `learn-mcp-step-12-auth` (currently zero-UUID placeholder)
- KV namespace: `learn-mcp-step-12-settings` (currently zero-UUID placeholder)
- Hyperdrive configs: `learn-mcp-step-12-shared` and `learn-mcp-step-12-enterprise` (currently zero-UUID placeholders)
- Queues: `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`
- Neon branches: `step-12` (from `step-11`) and `step-12-enterprise` (from `step-11-enterprise`)

## Defence Video

*(Add link here)*

## Screenshots

- `claude.png` *(pending)*
- `chatgpt.png` *(pending)*

## Reflection

- What I learned: *(write in your own words)*
- What was hard and how I got past it: *(write in your own words)*
- What I will learn next on my own: *(write in your own words)*
