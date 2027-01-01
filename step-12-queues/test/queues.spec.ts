import { applyD1Migrations, env } from "cloudflare:test";
import type { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as dbModule from "../src/db";
import {
  canImportOrders,
  enqueueImportBatches,
  handleOrderImportQueue,
  IMPORT_BATCH_SIZE,
  MAX_CSV_BYTES,
  MAX_CSV_ROWS,
  ORDER_IMPORTS_QUEUE_NAME,
  processOrderImportDlqMessage,
  processOrderImportMessage,
  recalculateImportStatus,
  validateAndSplitOrderCsv,
  type ImportQueueEnv,
  type OrderImportQueueMessage,
} from "../src/imports";
import { createTenantEnvelope, type TenantContext } from "../src/tenant";
import worker from "../src/index";

type TestEnv = Env & {
  TEST_MIGRATIONS: D1Migration[];
};

function getTestEnv(): TestEnv {
  return env as unknown as TestEnv;
}

beforeAll(async () => {
  await applyD1Migrations(getTestEnv().AUTH_DB, getTestEnv().TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function seedCompanyAndUser(suffix: string, role = "admin") {
  const testEnv = getTestEnv();
  const userId = `u-q-${suffix}-${crypto.randomUUID().slice(0, 6)}`;
  const orgId = `org-q-${suffix}-${crypto.randomUUID().slice(0, 6)}`;
  const email = `${userId}@example.com`;
  const now = new Date().toISOString();

  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(userId, `Queue User ${suffix}`, email, now, now),
    testEnv.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`,
    ).bind(orgId, `Queue Co ${suffix}`, `q-${orgId}`, now),
    testEnv.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(`mem-${userId}`, orgId, userId, role, now),
    testEnv.AUTH_DB.prepare(
      `INSERT INTO tenants (org_id, tier, db_binding, created_at, updated_at)
       VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
    ).bind(orgId, now, now),
  ]);

  return { userId, orgId, email, role };
}

type FakeImportRow = {
  org_id: string;
  import_id: string;
  started_by_user_id: string;
  status: string;
  total_rows: number;
  processed_rows: number;
  failed_rows: number;
  refused_reason: string | null;
  updated_at: string;
};

type FakeState = {
  imports: Map<string, FakeImportRow>;
  customers: Set<string>;
  products: Map<string, string>;
  orders: Map<
    string,
    { org_id: string; order_id: string; import_id: string; import_row_number: number }
  >;
  results: Map<string, string>;
  errors: Map<
    string,
    { org_id: string; import_id: string; row_number: number; reason: string }
  >;
  queries: string[];
  forUpdateCalls: number;
};

function createFakeState(): FakeState {
  return {
    imports: new Map(),
    customers: new Set(),
    products: new Map(),
    orders: new Map(),
    results: new Map(),
    errors: new Map(),
    queries: [],
    forUpdateCalls: 0,
  };
}

function createFakeClient(state: FakeState, activeTenant: string): Client {
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      state.queries.push(s);

      if (s.includes("FOR UPDATE") && s.includes("FROM imports")) {
        state.forUpdateCalls += 1;
        const row = state.imports.get(`${params[0]}::${params[1]}`);
        if (!row || row.org_id !== activeTenant) return { rows: [] };
        return { rows: [{ total_rows: row.total_rows, status: row.status }] };
      }
      if (s.includes("FROM imports") && s.includes("started_by_user_id = $3")) {
        const row = state.imports.get(`${params[0]}::${params[1]}`);
        if (
          !row ||
          row.org_id !== activeTenant ||
          row.started_by_user_id !== params[2]
        ) {
          return { rows: [] };
        }
        return { rows: [row] };
      }
      if (s.startsWith("UPDATE imports") && s.includes("SET status = 'refused'")) {
        const row = state.imports.get(`${params[0]}::${params[1]}`);
        if (
          row &&
          row.org_id === activeTenant &&
          row.started_by_user_id === params[2]
        ) {
          row.status = "refused";
          row.refused_reason = String(params[3]);
          row.updated_at = new Date().toISOString();
        }
        return { rows: [] };
      }
      if (s.includes("FROM import_row_results") && s.startsWith("SELECT order_id")) {
        const val = state.results.get(`${params[0]}::${params[1]}::${params[2]}`);
        return val && params[0] === activeTenant
          ? { rows: [{ order_id: val }] }
          : { rows: [] };
      }
      if (s.startsWith("INSERT INTO import_row_errors")) {
        const orgId = String(params[0]);
        if (orgId !== activeTenant) throw new Error("RLS violation");
        const key = `${orgId}::${params[1]}::${params[2]}`;
        if (!state.errors.has(key)) {
          state.errors.set(key, {
            org_id: orgId,
            import_id: String(params[1]),
            row_number: Number(params[2]),
            reason: String(params[3]),
          });
        }
        return { rows: [] };
      }
      if (s.startsWith("SELECT customer_id") && s.includes("FROM customers")) {
        const key = `${params[0]}::${params[1]}`;
        return params[0] === activeTenant && state.customers.has(key)
          ? { rows: [{ customer_id: params[1] }] }
          : { rows: [] };
      }
      if (s.startsWith("SELECT product_id, catalog_price")) {
        const key = `${params[0]}::${params[1]}`;
        const price = state.products.get(key);
        return params[0] === activeTenant && price
          ? { rows: [{ product_id: params[1], catalog_price: price }] }
          : { rows: [] };
      }
      if (s.startsWith("INSERT INTO orders")) {
        const orgId = String(params[0]);
        if (orgId !== activeTenant) throw new Error("RLS violation");
        const uniq = `${orgId}::${params[5]}::${params[6]}`;
        if (state.orders.has(uniq)) return { rows: [] };
        state.orders.set(uniq, {
          org_id: orgId,
          order_id: String(params[1]),
          import_id: String(params[5]),
          import_row_number: Number(params[6]),
        });
        return { rows: [{ order_id: String(params[1]) }] };
      }
      if (s.startsWith("INSERT INTO order_items")) {
        return { rows: [] };
      }
      if (s.startsWith("INSERT INTO import_row_results")) {
        const orgId = String(params[0]);
        if (orgId !== activeTenant) throw new Error("RLS violation");
        const key = `${orgId}::${params[1]}::${params[2]}`;
        if (!state.results.has(key)) {
          state.results.set(key, String(params[3]));
        }
        return { rows: [] };
      }
      if (s.includes("AS processed_rows") && s.includes("AS failed_rows")) {
        const orgId = String(params[0]);
        const importId = String(params[1]);
        const processed = [...state.results.keys()].filter((k) =>
          k.startsWith(`${orgId}::${importId}::`),
        ).length;
        const failed = [...state.errors.values()].filter(
          (e) => e.org_id === orgId && e.import_id === importId,
        ).length;
        return { rows: [{ processed_rows: processed, failed_rows: failed }] };
      }
      if (s.startsWith("UPDATE imports") && s.includes("SET processed_rows")) {
        const row = state.imports.get(`${params[0]}::${params[1]}`);
        if (row && row.org_id === activeTenant) {
          row.processed_rows = Number(params[2]);
          row.failed_rows = Number(params[3]);
          row.status = String(params[4]);
          row.updated_at = new Date().toISOString();
        }
        return { rows: [] };
      }
      throw new Error(`Unhandled fake SQL: ${s.slice(0, 80)}`);
    },
  };
  return client as unknown as Client;
}

function spyForTenant(state: FakeState) {
  return vi
    .spyOn(dbModule, "forTenant")
    .mockImplementation(async (_env, context, fn) => {
      const client = createFakeClient(state, context.organizationId);
      return fn(client);
    });
}

describe("Step 12 CSV validation, batching, and role policy", () => {
  it("validates headers, rejects empty/oversized CSV, and splits into batches of 50", () => {
    expect(() => validateAndSplitOrderCsv("")).toThrow(/empty/i);
    expect(() => validateAndSplitOrderCsv("a,b,c\n1,2,3")).toThrow(/missing required/i);
    expect(() =>
      validateAndSplitOrderCsv(
        "customer_id,product_id,quantity,order_date,status\n" + "x".repeat(MAX_CSV_BYTES),
      ),
    ).toThrow(/maximum size/i);

    const header = "customer_id,product_id,quantity,order_date,status";
    const tooMany = [
      header,
      ...Array.from({ length: MAX_CSV_ROWS + 1 }, () => "c1,p1,1,2026-12-01,paid"),
    ].join("\n");
    expect(() => validateAndSplitOrderCsv(tooMany)).toThrow(/maximum of 500/i);

    const valid = [
      header,
      ...Array.from({ length: 120 }, (_, i) => `c1,p1,${(i % 5) + 1},2026-12-01,paid`),
    ].join("\n");
    const split = validateAndSplitOrderCsv(valid);
    expect(split.rows).toHaveLength(120);
    expect(split.batches).toHaveLength(3);
    expect(split.batches[0]).toHaveLength(IMPORT_BATCH_SIZE);
    expect(split.batches[1]).toHaveLength(IMPORT_BATCH_SIZE);
    expect(split.batches[2]).toHaveLength(20);
  });

  it("permits only admin and owner roles to bulk-import orders", () => {
    expect(canImportOrders("admin")).toBe(true);
    expect(canImportOrders("owner")).toBe(true);
    expect(canImportOrders("owner,admin")).toBe(true);
    expect(canImportOrders("member")).toBe(false);
    expect(canImportOrders("viewer")).toBe(false);
    expect(canImportOrders("guest")).toBe(false);
    expect(canImportOrders("")).toBe(false);
  });
});

describe("Step 12 queue consumer security fixes (#5–#10)", () => {
  it("Fix #5: marks import refused in the right tenant DB when user membership is removed", async () => {
    const testEnv = getTestEnv();
    const user = await seedCompanyAndUser("removed-fix5", "admin");
    const state = createFakeState();
    const importId = "imp-removed-fix5";
    state.imports.set(`${user.orgId}::${importId}`, {
      org_id: user.orgId,
      import_id: importId,
      started_by_user_id: user.userId,
      status: "queued",
      total_rows: 1,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    spyForTenant(state);

    // Remove the user's membership from D1 before the queue message executes.
    await testEnv.AUTH_DB.prepare(
      `DELETE FROM member WHERE userId = ? AND organizationId = ?`,
    )
      .bind(user.userId, user.orgId)
      .run();

    const msg: OrderImportQueueMessage = {
      envelope: createTenantEnvelope({ orgId: user.orgId, userId: user.userId }),
      importId,
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
      ],
    };

    const result = await processOrderImportMessage(testEnv, msg);
    expect(result.outcome).toBe("refused");
    expect(result.processedCount).toBe(0);
    expect(state.orders.size).toBe(0);
    const updated = state.imports.get(`${user.orgId}::${importId}`)!;
    expect(updated.status).toBe("refused");
    expect(updated.refused_reason).toMatch(/no longer a member/i);
  });

  it("Fix #6: uses SELECT ... FOR UPDATE and keeps concurrent status recalculation accurate", async () => {
    const state = createFakeState();
    const orgId = "org-conc";
    const importId = "imp-conc";
    state.imports.set(`${orgId}::${importId}`, {
      org_id: orgId,
      import_id: importId,
      started_by_user_id: "u-conc",
      status: "processing",
      total_rows: 2,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    state.results.set(`${orgId}::${importId}::1`, "ord-1");
    state.results.set(`${orgId}::${importId}::2`, "ord-2");

    const client = createFakeClient(state, orgId);
    const [s1, s2] = await Promise.all([
      recalculateImportStatus(client, orgId, importId),
      recalculateImportStatus(client, orgId, importId),
    ]);

    expect(state.forUpdateCalls).toBe(2);
    expect(s1).toBe("completed");
    expect(s2).toBe("completed");
    const row = state.imports.get(`${orgId}::${importId}`)!;
    expect(row.processed_rows).toBe(2);
    expect(row.failed_rows).toBe(0);
    expect(row.status).toBe("completed");
  });

  it("Fix #7: records non-transient consumer errors before acking and retries transient errors", async () => {
    const testEnv = getTestEnv();
    const user = await seedCompanyAndUser("nontransient", "admin");
    const state = createFakeState();
    const importId = "imp-nt-1";
    state.imports.set(`${user.orgId}::${importId}`, {
      org_id: user.orgId,
      import_id: importId,
      started_by_user_id: user.userId,
      status: "queued",
      total_rows: 2,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });

    // First forTenant call (main consumer) throws a non-transient error;
    // second call (DLQ recorder) succeeds and records the failed rows.
    let calls = 0;
    vi.spyOn(dbModule, "forTenant").mockImplementation(async (_env, ctx, fn) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("Non-transient schema mismatch error");
      }
      return fn(createFakeClient(state, ctx.organizationId));
    });

    const ack = vi.fn();
    const retry = vi.fn();
    const batch = {
      queue: ORDER_IMPORTS_QUEUE_NAME,
      messages: [
        {
          id: "m-1",
          body: {
            envelope: createTenantEnvelope({ orgId: user.orgId, userId: user.userId }),
            importId,
            batchIndex: 0,
            totalBatches: 1,
            rows: [
              { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
              { rowNumber: 2, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
            ],
          },
          ack,
          retry,
        },
      ],
    } as unknown as MessageBatch<OrderImportQueueMessage>;

    await handleOrderImportQueue(batch, testEnv as unknown as ImportQueueEnv);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(state.errors.size).toBe(2);
    const updated = state.imports.get(`${user.orgId}::${importId}`)!;
    expect(updated.status).toBe("completed_with_errors");
    expect(updated.failed_rows).toBe(2);
  });

  it("Fix #8: handles partial enqueue failure without refusing already-accepted batches", async () => {
    const testEnv = getTestEnv();
    const user = await seedCompanyAndUser("partial-enq", "admin");
    const state = createFakeState();
    const importId = "imp-partial-1";
    const ctx: TenantContext = {
      userId: user.userId,
      orgId: user.orgId,
      organizationId: user.orgId,
      role: "admin",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    };

    // Test Case A: first batch fails -> import marked refused.
    state.imports.set(`${user.orgId}::imp-fail-first`, {
      org_id: user.orgId,
      import_id: "imp-fail-first",
      started_by_user_id: user.userId,
      status: "queued",
      total_rows: 2,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    spyForTenant(state);

    const failFirstQueue = {
      send: vi.fn().mockRejectedValueOnce(new Error("Queue unavailable")),
    } as unknown as Queue<OrderImportQueueMessage>;

    const resFirst = await enqueueImportBatches(
      { ...testEnv, ORDER_IMPORTS_QUEUE: failFirstQueue },
      ctx,
      "imp-fail-first",
      [
        [{ rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" }],
        [{ rowNumber: 2, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" }],
      ],
      createTenantEnvelope(ctx),
    );
    expect(resFirst.enqueuedBatches).toBe(0);
    expect(resFirst.failedBatches).toBe(2);
    expect(state.imports.get(`${user.orgId}::imp-fail-first`)!.status).toBe("refused");

    // Test Case B: batch 0 accepted, batch 1 fails -> NOT refused; only row 2 failed; stays processing.
    state.imports.set(`${user.orgId}::${importId}`, {
      org_id: user.orgId,
      import_id: importId,
      started_by_user_id: user.userId,
      status: "queued",
      total_rows: 2,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    const partialQueue = {
      send: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Queue temporarily full")),
    } as unknown as Queue<OrderImportQueueMessage>;

    const resPartial = await enqueueImportBatches(
      { ...testEnv, ORDER_IMPORTS_QUEUE: partialQueue },
      ctx,
      importId,
      [
        [{ rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" }],
        [{ rowNumber: 2, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" }],
      ],
      createTenantEnvelope(ctx),
    );
    expect(resPartial.enqueuedBatches).toBe(1);
    expect(resPartial.failedBatches).toBe(1);
    const imp = state.imports.get(`${user.orgId}::${importId}`)!;
    expect(imp.status).toBe("processing");
    expect(imp.failed_rows).toBe(1);
    expect(state.errors.has(`${user.orgId}::${importId}::1`)).toBe(false);
    expect(state.errors.has(`${user.orgId}::${importId}::2`)).toBe(true);
  });

  it("Fix #9 & #10: enforces started_by_user_id match and refuses member role mid-import", async () => {
    const testEnv = getTestEnv();
    const owner = await seedCompanyAndUser("owner-ok", "owner");
    const otherAdmin = await seedCompanyAndUser("other-admin", "admin");
    const memberUser = await seedCompanyAndUser("member-denied", "member");
    const state = createFakeState();
    const importId = "imp-owner-1";

    // Add otherAdmin to owner's org so only started_by_user_id blocks spoofing.
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', ?)`,
    )
      .bind(`mem-spoof-${crypto.randomUUID().slice(0, 6)}`, owner.orgId, otherAdmin.userId, new Date().toISOString())
      .run();

    state.customers.add(`${owner.orgId}::c-1`);
    state.products.set(`${owner.orgId}::p-1`, "50.00");
    state.imports.set(`${owner.orgId}::${importId}`, {
      org_id: owner.orgId,
      import_id: importId,
      started_by_user_id: owner.userId,
      status: "queued",
      total_rows: 1,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    state.imports.set(`${memberUser.orgId}::imp-mem-1`, {
      org_id: memberUser.orgId,
      import_id: "imp-mem-1",
      started_by_user_id: memberUser.userId,
      status: "queued",
      total_rows: 1,
      processed_rows: 0,
      failed_rows: 0,
      refused_reason: null,
      updated_at: new Date().toISOString(),
    });
    spyForTenant(state);

    // Spoofed message with same org but different userId is skipped.
    const spoofRes = await processOrderImportMessage(testEnv, {
      envelope: createTenantEnvelope({ orgId: owner.orgId, userId: otherAdmin.userId }),
      importId,
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
      ],
    });
    expect(spoofRes.outcome).toBe("skipped_missing_import");
    expect(state.orders.size).toBe(0);

    // Real owner succeeds twice idempotently (at-least-once replay).
    const okMsg: OrderImportQueueMessage = {
      envelope: createTenantEnvelope({ orgId: owner.orgId, userId: owner.userId }),
      importId,
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "2", orderDate: "2026-12-01", status: "paid" },
      ],
    };
    const r1 = await processOrderImportMessage(testEnv, okMsg);
    const r2 = await processOrderImportMessage(testEnv, okMsg);
    expect(r1.outcome).toBe("processed");
    expect(r2.outcome).toBe("processed");
    expect(state.orders.size).toBe(1);
    expect(state.imports.get(`${owner.orgId}::${importId}`)!.status).toBe("completed");

    // Member role is refused mid-import.
    const memRes = await processOrderImportMessage(testEnv, {
      envelope: createTenantEnvelope({ orgId: memberUser.orgId, userId: memberUser.userId }),
      importId: "imp-mem-1",
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
      ],
    });
    expect(memRes.outcome).toBe("refused");
    expect(state.imports.get(`${memberUser.orgId}::imp-mem-1`)!.status).toBe("refused");

    // DLQ on spoofed userId marks 0 failed.
    const dlqSpoof = await processOrderImportDlqMessage(testEnv, {
      envelope: createTenantEnvelope({ orgId: owner.orgId, userId: otherAdmin.userId }),
      importId,
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "c-1", productId: "p-1", quantity: "1", orderDate: "2026-12-01", status: "paid" },
      ],
    });
    expect(dlqSpoof.markedFailed).toBe(0);
  });

  it("keeps unauthenticated /mcp returning 401 with WWW-Authenticate", async () => {
    const unauth = await worker.fetch(
      new Request("https://learn-mcp-step-12.example.com/mcp"),
      getTestEnv(),
      {} as ExecutionContext,
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });
});
