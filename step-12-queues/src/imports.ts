import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import {
  forTenant,
  sanitizePostgresErrorMessage,
  type PostgresEnv,
} from "./db";
import {
  createTenantEnvelope,
  getTenantRegistryEntry,
  hasAdminRole,
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { enforceWriteRateLimit, type UserStateEnv } from "./user-state";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-12-order-imports-dlq";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_CSV_BYTES = 100_000;
export const MAX_CSV_ROWS = 500;
export const MAX_REPORTED_ERRORS = 25;

export const REQUIRED_CSV_HEADERS = [
  "customer_id",
  "product_id",
  "quantity",
  "order_date",
  "status",
] as const;

export type ImportStatus =
  | "queued"
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "refused";

export type OrderImportRow = {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantity: string;
  orderDate: string;
  status: string;
};

export type OrderImportQueueMessage = {
  envelope: TenantEnvelope;
  importId: string;
  batchIndex: number;
  totalBatches: number;
  rows: OrderImportRow[];
};

export type ImportQueueEnv = PostgresEnv &
  UserStateEnv & {
    AUTH_DB: D1Database;
    ORDER_IMPORTS_QUEUE: Queue<OrderImportQueueMessage>;
  };

/**
 * Minimal RFC-4180-compatible CSV parser supporting quoted fields, escaped quotes,
 * commas inside quotes, and LF/CRLF line endings.
 */
export function parseCsvRecords(csv: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csv[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim().length > 0)) {
        records.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error("CSV contains an unclosed quoted field.");
  }

  row.push(field);
  if (row.some((cell) => cell.trim().length > 0)) {
    records.push(row);
  }
  return records;
}

export function validateAndSplitOrderCsv(csv: string): {
  rows: OrderImportRow[];
  batches: OrderImportRow[][];
} {
  const bytes = new TextEncoder().encode(csv).byteLength;
  if (bytes === 0) {
    throw new Error("CSV input cannot be empty.");
  }
  if (bytes > MAX_CSV_BYTES) {
    throw new Error(
      `CSV exceeds maximum size of ${MAX_CSV_BYTES.toLocaleString()} bytes.`,
    );
  }

  const records = parseCsvRecords(csv);
  if (records.length < 2) {
    throw new Error(
      "CSV must include a header row and at least one data row.",
    );
  }

  const header = records[0].map((h) => h.trim().toLowerCase());
  const missing = REQUIRED_CSV_HEADERS.filter((col) => !header.includes(col));
  if (missing.length > 0) {
    throw new Error(
      `CSV header is missing required column(s): ${missing.join(", ")}. Expected: ${REQUIRED_CSV_HEADERS.join(", ")}.`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > MAX_CSV_ROWS) {
    throw new Error(
      `CSV exceeds maximum of ${MAX_CSV_ROWS} rows per import (got ${dataRecords.length}).`,
    );
  }

  const idx = {
    customerId: header.indexOf("customer_id"),
    productId: header.indexOf("product_id"),
    quantity: header.indexOf("quantity"),
    orderDate: header.indexOf("order_date"),
    status: header.indexOf("status"),
  };

  const rows: OrderImportRow[] = dataRecords.map((cells, i) => ({
    rowNumber: i + 1,
    customerId: (cells[idx.customerId] ?? "").trim(),
    productId: (cells[idx.productId] ?? "").trim(),
    quantity: (cells[idx.quantity] ?? "").trim(),
    orderDate: (cells[idx.orderDate] ?? "").trim(),
    status: (cells[idx.status] ?? "").trim().toLowerCase(),
  }));

  const batches: OrderImportRow[][] = [];
  for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
    batches.push(rows.slice(i, i + IMPORT_BATCH_SIZE));
  }

  return { rows, batches };
}

/**
 * Only `admin` and `owner` roles may bulk-import orders.
 * Rejects `member`, `viewer`, and any unknown role.
 */
export function canImportOrders(role: string): boolean {
  const tokens = role
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  return hasAdminRole(role) || tokens.includes("owner");
}

function validateImportRow(row: OrderImportRow):
  | {
      ok: true;
      customerId: string;
      productId: string;
      quantity: number;
      orderDate: string;
      status: "paid" | "pending";
    }
  | { ok: false; reason: string } {
  if (!row.customerId) {
    return { ok: false, reason: "Missing customer_id." };
  }
  if (!row.productId) {
    return { ok: false, reason: "Missing product_id." };
  }
  if (!/^\d+$/.test(row.quantity)) {
    return { ok: false, reason: `Invalid quantity "${row.quantity}" (must be a positive integer).` };
  }
  const quantity = Number(row.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
    return { ok: false, reason: `Quantity ${row.quantity} must be between 1 and 10000.` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.orderDate)) {
    return { ok: false, reason: `Invalid order_date "${row.orderDate}" (expected YYYY-MM-DD).` };
  }
  const parsedDate = new Date(`${row.orderDate}T00:00:00Z`);
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== row.orderDate
  ) {
    return { ok: false, reason: `Invalid calendar date "${row.orderDate}".` };
  }
  const status = row.status || "pending";
  if (status !== "paid" && status !== "pending") {
    return { ok: false, reason: `Invalid status "${status}" (expected "paid" or "pending").` };
  }

  return {
    ok: true,
    customerId: row.customerId,
    productId: row.productId,
    quantity,
    orderDate: row.orderDate,
    status,
  };
}

/**
 * Locks the parent `imports` row (`FOR UPDATE`) inside the active transaction
 * before reading row counts and updating status, preventing concurrent queue
 * consumers from writing stale counts or missing completion.
 */
export async function recalculateImportStatus(
  client: Client,
  orgId: string,
  importId: string,
): Promise<ImportStatus | null> {
  const locked = await client.query<{
    total_rows: number;
    status: ImportStatus;
  }>(
    `SELECT total_rows, status
     FROM imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [orgId, importId],
  );
  const parent = locked.rows[0];
  if (!parent || parent.status === "refused") {
    return parent?.status ?? null;
  }

  const counts = await client.query<{
    processed_rows: number;
    failed_rows: number;
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM import_row_results r WHERE r.org_id = $1 AND r.import_id = $2) AS processed_rows,
       (SELECT COUNT(*)::int FROM import_row_errors e WHERE e.org_id = $1 AND e.import_id = $2) AS failed_rows`,
    [orgId, importId],
  );
  const row = counts.rows[0] ?? { processed_rows: 0, failed_rows: 0 };

  const finished = row.processed_rows + row.failed_rows >= parent.total_rows;
  const nextStatus: ImportStatus = !finished
    ? "processing"
    : row.failed_rows > 0
      ? "completed_with_errors"
      : "completed";

  await client.query(
    `UPDATE imports
     SET processed_rows = $3,
         failed_rows = $4,
         status = $5,
         updated_at = NOW()
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, row.processed_rows, row.failed_rows, nextStatus],
  );

  return nextStatus;
}

async function markImportRefused(
  client: Client,
  orgId: string,
  importId: string,
  startedByUserId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE imports
     SET status = 'refused',
         refused_reason = $4,
         updated_at = NOW()
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3`,
    [orgId, importId, startedByUserId, reason.slice(0, 500)],
  );
}

async function recordRowError(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_errors (org_id, import_id, row_number, reason)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, rowNumber, reason.slice(0, 500)],
  );
}

function isTransientPostgresError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /timeout|econnreset|connection terminated|too many clients|deadlock|could not serialize|57P01|53300|40001|40P01/i.test(
    msg,
  );
}

/**
 * Processes a single validated Queue message body against Neon under tenant RLS.
 * Exported directly so integration tests can invoke the real consumer logic.
 */
export async function processOrderImportMessage(
  env: PostgresEnv & { AUTH_DB: D1Database },
  payload: OrderImportQueueMessage,
): Promise<{
  outcome: "processed" | "refused" | "skipped_missing_import";
  processedCount: number;
  failedCount: number;
  refusedReason?: string;
}> {
  const { envelope, importId, rows } = payload;
  if (!envelope?.orgId || !envelope?.userId || !importId || !Array.isArray(rows)) {
    throw new Error("Invalid order import queue message payload.");
  }

  // Authority at run time: re-check live membership, role, and tenant routing in D1
  // before writing any business rows.
  let tenantContext: TenantContext | null = null;
  let registryLookupFailed = false;
  try {
    tenantContext = await resolveTenantContext(
      env.AUTH_DB,
      envelope.userId,
      envelope.orgId,
    );
  } catch {
    registryLookupFailed = true;
    tenantContext = null;
  }

  if (!tenantContext || !canImportOrders(tenantContext.role)) {
    const reason = registryLookupFailed
      ? "Import refused: tenant registry entry is missing or invalid."
      : !tenantContext
        ? "Import refused: the user who started this import is no longer a member of this company."
        : "Import refused: the user no longer has a role permitted to import orders.";

    // When membership is missing (removed user), resolve the tenant registry independently
    // so we can mark the import refused in the right tenant DB without writing any orders.
    if (!registryLookupFailed) {
      let routeBinding = tenantContext?.dbBinding;
      let routeOrgId = tenantContext?.orgId;
      if (!routeBinding || !routeOrgId) {
        try {
          const registry = await getTenantRegistryEntry(env.AUTH_DB, envelope.orgId);
          routeOrgId = registry.orgId;
          routeBinding = registry.dbBinding;
        } catch {
          routeBinding = undefined;
          routeOrgId = undefined;
        }
      }

      if (routeOrgId && routeBinding) {
        await forTenant(
          env,
          { organizationId: routeOrgId, dbBinding: routeBinding },
          async (client) => {
            await markImportRefused(
              client,
              routeOrgId!,
              importId,
              envelope.userId,
              reason,
            );
          },
        );
      }
    }

    return { outcome: "refused", processedCount: 0, failedCount: 0, refusedReason: reason };
  }

  // Capture verified context for the transaction.
  const verifiedContext = tenantContext;
  return forTenant(env, verifiedContext, async (client) => {
    // Verify org_id, import_id, AND started_by_user_id match the verified envelope.
    const importCheck = await client.query<{
      import_id: string;
      status: ImportStatus;
      started_by_user_id: string;
    }>(
      `SELECT import_id, status, started_by_user_id
       FROM imports
       WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3`,
      [verifiedContext.orgId, importId, verifiedContext.userId],
    );

    const importRow = importCheck.rows[0];
    if (!importRow) {
      // Import does not exist for this user/company (or was spoofed).
      return {
        outcome: "skipped_missing_import" as const,
        processedCount: 0,
        failedCount: 0,
      };
    }

    if (importRow.status === "refused") {
      return {
        outcome: "refused" as const,
        processedCount: 0,
        failedCount: 0,
        refusedReason: "Import was previously refused.",
      };
    }

    let processedCount = 0;
    let failedCount = 0;

    for (const row of rows) {
      // Skip rows already recorded (idempotent at-least-once delivery).
      const alreadyDone = await client.query<{ order_id: string }>(
        `SELECT order_id
         FROM import_row_results
         WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
        [verifiedContext.orgId, importId, row.rowNumber],
      );
      if (alreadyDone.rows.length > 0) {
        continue;
      }

      const validated = validateImportRow(row);
      if (!validated.ok) {
        await recordRowError(
          client,
          verifiedContext.orgId,
          importId,
          row.rowNumber,
          validated.reason,
        );
        failedCount += 1;
        continue;
      }

      const customerCheck = await client.query<{ customer_id: string }>(
        `SELECT customer_id
         FROM customers
         WHERE org_id = $1 AND customer_id = $2`,
        [verifiedContext.orgId, validated.customerId],
      );
      if (customerCheck.rows.length === 0) {
        await recordRowError(
          client,
          verifiedContext.orgId,
          importId,
          row.rowNumber,
          `Customer "${validated.customerId}" not found in this company.`,
        );
        failedCount += 1;
        continue;
      }

      const productCheck = await client.query<{
        product_id: string;
        catalog_price: string;
      }>(
        `SELECT product_id, catalog_price::text
         FROM products
         WHERE org_id = $1 AND product_id = $2 AND active = true`,
        [verifiedContext.orgId, validated.productId],
      );
      if (productCheck.rows.length === 0) {
        await recordRowError(
          client,
          verifiedContext.orgId,
          importId,
          row.rowNumber,
          `Active product "${validated.productId}" not found in this company.`,
        );
        failedCount += 1;
        continue;
      }

      const unitPrice = productCheck.rows[0].catalog_price;
      const orderId = `imp-${importId}-${row.rowNumber}`;

      const insertedOrder = await client.query<{ order_id: string }>(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date, status, import_id, import_row_number)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, import_id, import_row_number)
           WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL
         DO NOTHING
         RETURNING order_id`,
        [
          verifiedContext.orgId,
          orderId,
          validated.customerId,
          validated.orderDate,
          validated.status,
          importId,
          row.rowNumber,
        ],
      );

      if (insertedOrder.rows.length > 0) {
        await client.query(
          `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES ($1, $2, 1, $3, $4, $5)
           ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
          [
            verifiedContext.orgId,
            orderId,
            validated.productId,
            validated.quantity,
            unitPrice,
          ],
        );
      }

      await client.query(
        `INSERT INTO import_row_results (org_id, import_id, row_number, order_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [verifiedContext.orgId, importId, row.rowNumber, orderId],
      );
      processedCount += 1;
    }

    await recalculateImportStatus(client, verifiedContext.orgId, importId);
    return {
      outcome: "processed" as const,
      processedCount,
      failedCount,
    };
  });
}

/**
 * Dead-letter queue handler: marks every unprocessed row in exhausted messages
 * as failed so the import finishes instead of waiting indefinitely.
 */
export async function processOrderImportDlqMessage(
  env: PostgresEnv & { AUTH_DB: D1Database },
  payload: OrderImportQueueMessage,
  reason = "Message exhausted retries and was moved to the dead-letter queue.",
): Promise<{ markedFailed: number }> {
  const { envelope, importId, rows } = payload;
  if (!envelope?.orgId || !envelope?.userId || !importId || !Array.isArray(rows)) {
    return { markedFailed: 0 };
  }

  let registry;
  try {
    registry = await getTenantRegistryEntry(env.AUTH_DB, envelope.orgId);
  } catch {
    return { markedFailed: 0 };
  }

  return forTenant(
    env,
    { organizationId: registry.orgId, dbBinding: registry.dbBinding },
    async (client) => {
      const importCheck = await client.query<{ import_id: string }>(
        `SELECT import_id
         FROM imports
         WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3`,
        [registry.orgId, importId, envelope.userId],
      );
      if (importCheck.rows.length === 0) {
        return { markedFailed: 0 };
      }

      let markedFailed = 0;
      for (const row of rows) {
        const alreadyDone = await client.query<{ order_id: string }>(
          `SELECT order_id
           FROM import_row_results
           WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
          [registry.orgId, importId, row.rowNumber],
        );
        if (alreadyDone.rows.length > 0) {
          continue;
        }
        await recordRowError(
          client,
          registry.orgId,
          importId,
          row.rowNumber,
          reason,
        );
        markedFailed += 1;
      }

      await recalculateImportStatus(client, registry.orgId, importId);
      return { markedFailed };
    },
  );
}

/**
 * Enqueues import batches sequentially and handles partial enqueue failures cleanly:
 * - If 0 batches were accepted by the Queue, marks the import `refused`.
 * - If 1+ batches were already accepted, records errors ONLY for un-enqueued rows and
 *   recalculates status so accepted batches can still finish without being prematurely refused.
 */
export async function enqueueImportBatches(
  env: Pick<ImportQueueEnv, "ORDER_IMPORTS_QUEUE"> & PostgresEnv,
  context: TenantContext,
  importId: string,
  batches: OrderImportRow[][],
  envelope: TenantEnvelope,
): Promise<{
  enqueuedBatches: number;
  failedBatches: number;
  enqueueError?: string;
}> {
  let enqueuedBatches = 0;
  try {
    for (let i = 0; i < batches.length; i += 1) {
      const message: OrderImportQueueMessage = {
        envelope,
        importId,
        batchIndex: i,
        totalBatches: batches.length,
        rows: batches[i],
      };
      await env.ORDER_IMPORTS_QUEUE.send(message);
      enqueuedBatches += 1;
    }
    return { enqueuedBatches, failedBatches: 0 };
  } catch (err) {
    const safeMsg = sanitizePostgresErrorMessage(err);
    const failedBatches = batches.length - enqueuedBatches;

    await forTenant(env, context, async (client) => {
      if (enqueuedBatches === 0) {
        await markImportRefused(
          client,
          context.orgId,
          importId,
          context.userId,
          `Failed to enqueue import batches: ${safeMsg}`,
        );
        return;
      }

      const unenqueuedRows = batches.slice(enqueuedBatches).flat();
      for (const row of unenqueuedRows) {
        await recordRowError(
          client,
          context.orgId,
          importId,
          row.rowNumber,
          `Batch was not enqueued due to queue error: ${safeMsg}`,
        );
      }
      await recalculateImportStatus(client, context.orgId, importId);
    });

    return { enqueuedBatches, failedBatches, enqueueError: safeMsg };
  }
}

/**
 * Cloudflare Worker `queue()` consumer for both the main order-imports queue
 * and its dead-letter queue.
 * - Transient DB errors on the main queue trigger `message.retry()`.
 * - Non-transient errors record every unprocessed row as failed before `message.ack()`
 *   so no batch is silently dropped and imports always reach a terminal state.
 */
export async function handleOrderImportQueue(
  batch: MessageBatch<OrderImportQueueMessage>,
  env: ImportQueueEnv,
): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORTS_DLQ_NAME;

  for (const message of batch.messages) {
    try {
      if (isDlq) {
        await processOrderImportDlqMessage(env, message.body);
      } else {
        await processOrderImportMessage(env, message.body);
      }
      message.ack();
    } catch (err) {
      const safeMsg = sanitizePostgresErrorMessage(err);
      if (!isDlq && isTransientPostgresError(err)) {
        message.retry();
        continue;
      }

      if (!isDlq) {
        try {
          await processOrderImportDlqMessage(
            env,
            message.body,
            `Non-retryable processing error: ${safeMsg}`,
          );
          message.ack();
        } catch (recordErr) {
          console.error(
            `[queue:${batch.queue}] failed recording non-retryable error: ${sanitizePostgresErrorMessage(recordErr)}`,
          );
          message.retry();
        }
      } else {
        console.error(`[queue:${batch.queue}] DLQ handler error: ${safeMsg}`);
        if (isTransientPostgresError(err)) {
          message.retry();
        } else {
          message.ack();
        }
      }
    }
  }
}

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

export function registerImportTools(
  server: McpServer,
  env: ImportQueueEnv,
  context: TenantContext,
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (Background Queue)",
      description:
        "Admin/owner-only tool. Validate CSV order data (required header: customer_id,product_id,quantity,order_date,status), split it into batches of 50 rows, enqueue them on the background order-imports queue with your verified tenant envelope, and return an importId immediately. Check progress with get_import_status. Rate limited to 20 write calls per minute.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .max(MAX_CSV_BYTES)
          .describe(
            "CSV text with header customer_id,product_id,quantity,order_date,status (max 100 KB, 500 rows).",
          ),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum([
          "queued",
          "processing",
          "completed",
          "completed_with_errors",
          "refused",
        ]),
        totalRows: z.number().int(),
        batchCount: z.number().int(),
        batchSize: z.number().int(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async ({ csv }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      if (!canImportOrders(context.role)) {
        return errorResult(
          "Only company admins and owners are permitted to bulk-import orders.",
        );
      }

      let parsed: { rows: OrderImportRow[]; batches: OrderImportRow[][] };
      try {
        parsed = validateAndSplitOrderCsv(csv);
      } catch (err) {
        return errorResult((err as Error).message);
      }

      const importId = `imp-${crypto.randomUUID().slice(0, 12)}`;
      const envelope = createTenantEnvelope(context);

      try {
        await forTenant(env, context, async (client) => {
          await client.query(
            `INSERT INTO imports (org_id, import_id, started_by_user_id, status, total_rows)
             VALUES ($1, $2, $3, 'queued', $4)`,
            [context.orgId, importId, context.userId, parsed.rows.length],
          );
        });
      } catch (err) {
        return errorResult(
          `Unable to start bulk import: ${sanitizePostgresErrorMessage(err)}`,
        );
      }

      const enqueueResult = await enqueueImportBatches(
        env,
        context,
        importId,
        parsed.batches,
        envelope,
      );

      if (enqueueResult.enqueueError) {
        if (enqueueResult.enqueuedBatches === 0) {
          return errorResult(
            `Unable to enqueue import ${importId} (marked refused): ${enqueueResult.enqueueError}`,
          );
        }
        return errorResult(
          `Import ${importId} partially enqueued: ${enqueueResult.enqueuedBatches}/${parsed.batches.length} batch(es) accepted; remaining batch rows recorded as failed. Check get_import_status with importId "${importId}".`,
        );
      }

      const payload = {
        importId,
        status: "queued" as const,
        totalRows: parsed.rows.length,
        batchCount: parsed.batches.length,
        batchSize: IMPORT_BATCH_SIZE,
      };
      return successResult(
        `Queued import ${importId}: ${payload.totalRows} row(s) in ${payload.batchCount} batch(es). Use get_import_status with importId "${importId}" to track progress.`,
        payload,
      );
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Import Status",
      description:
        "Check the progress of a background CSV order import started by the signed-in user in their current company. Returns rows processed, rows failed (capped summary with reasons), and whether the import has finished.",
      inputSchema: z.object({
        importId: z.string().trim().min(1).max(120),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum([
          "queued",
          "processing",
          "completed",
          "completed_with_errors",
          "refused",
        ]),
        finished: z.boolean(),
        totalRows: z.number().int(),
        processedRows: z.number().int(),
        failedRows: z.number().int(),
        refusedReason: z.string().nullable(),
        errors: z.array(
          z.object({
            rowNumber: z.number().int(),
            reason: z.string(),
          }),
        ),
        errorsTruncated: z.boolean(),
        updatedAt: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ importId }) => {
      try {
        const result = await forTenant(env, context, async (client) => {
          const importRes = await client.query<{
            import_id: string;
            status: ImportStatus;
            total_rows: number;
            processed_rows: number;
            failed_rows: number;
            refused_reason: string | null;
            updated_at: Date | string;
          }>(
            `SELECT import_id, status, total_rows, processed_rows, failed_rows, refused_reason, updated_at
             FROM imports
             WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3`,
            [context.orgId, importId, context.userId],
          );

          const row = importRes.rows[0];
          if (!row) {
            return null;
          }

          const errRes = await client.query<{
            row_number: number;
            reason: string;
          }>(
            `SELECT row_number, reason
             FROM import_row_errors
             WHERE org_id = $1 AND import_id = $2
             ORDER BY row_number ASC
             LIMIT $3`,
            [context.orgId, importId, MAX_REPORTED_ERRORS + 1],
          );

          const truncated = errRes.rows.length > MAX_REPORTED_ERRORS;
          const errors = errRes.rows.slice(0, MAX_REPORTED_ERRORS).map((e) => ({
            rowNumber: e.row_number,
            reason: e.reason,
          }));

          const updatedAt =
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at);

          return {
            importId: row.import_id,
            status: row.status,
            finished:
              row.status === "completed" ||
              row.status === "completed_with_errors" ||
              row.status === "refused",
            totalRows: row.total_rows,
            processedRows: row.processed_rows,
            failedRows: row.failed_rows,
            refusedReason: row.refused_reason,
            errors,
            errorsTruncated: truncated,
            updatedAt,
          };
        });

        if (!result) {
          return errorResult(`Import "${importId}" not found for your account in this company.`);
        }

        return successResult(JSON.stringify(result, null, 2), result);
      } catch (err) {
        return errorResult(
          `Unable to read import status: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );
}
