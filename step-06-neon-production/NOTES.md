# Step 06 — Production Data Tools on Neon: Hyperdrive, Writes, and Row-Level Security

- **Live `/mcp` Endpoint:** *(Pending Phase 4/5 remote Neon `step-06`, D1, Hyperdrive setup & deployment)*
- **Worker Name:** `learn-mcp-step-06`
- **Auth Database (Cloudflare D1):** `learn-mcp-step-06-auth` *(pending Phase 4 creation)*
- **Business Database (Neon Postgres):** Dedicated `step-06` / `step-06-dev` branches via Cloudflare Hyperdrive (`HYPERDRIVE` binding, query caching disabled)

---

## 1. Architecture & Connection Pooling (Hyperdrive + Least-Privilege Role)

- **Hyperdrive (`HYPERDRIVE`):** Workers connect to Neon through `env.HYPERDRIVE.connectionString` ([src/db.ts](src/db.ts)) so short-lived Worker isolates reuse pooled connections without exhausting Neon's connection limit.
- **Query caching turned off:** Hyperdrive config sets `"caching": { "disabled": true }` because Hyperdrive caches by SQL query text and would ignore transaction-local `app.tenant_id`, risking cross-tenant leaks across identical queries.
- **Separate DB roles ([0005_rls_and_app_role.sql](db/migrations/0005_rls_and_app_role.sql)):**
  - Owner role runs migrations (`0001`–`0005`) and seeding only.
  - Worker connector role `stockroom_app` is created in SQL with `LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION` (never created in the Neon Console, where new roles inherit `neon_superuser` / `BYPASSRLS`), granted only `SELECT, INSERT, UPDATE, DELETE` on business tables, and denied schema DDL and `TRUNCATE`.

---

## 2. Row-Level Security & `forTenant` Transaction Boundary

- **Forced RLS on every business table:** `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` are enabled on `categories`, `customers`, `products`, `orders`, `order_items`, and `staging.flat_sales`, so policies apply even to the table owner.
- **Fail-closed `USING` + `WITH CHECK` policies (`TO PUBLIC`):**
  ```sql
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true))
  ```
  When no transaction tenant is set (`null`), `org_id = NULL` evaluates to unknown — reads return `0` rows and writes fail.
- **Single tenant transaction helper (`forTenant` in [src/db.ts](src/db.ts)):** Every tool opens one transaction (`BEGIN`), executes `SELECT set_config('app.tenant_id', $1, true)` from the verified Better Auth `organizationId`, executes its parameterized queries, and commits (or rolls back on any error). Setting `is_local = true` guarantees pooled Hyperdrive connections never carry tenant state to the next request.
- **Lesson 19.10 gap closures:**
  - `TRUNCATE` is explicitly revoked from `PUBLIC`, `stockroom_app`, and `CURRENT_USER`.
  - No `SECURITY DEFINER` functions, non-`security_invoker` views, or materialized views are exposed to the connector role.
  - Validation/lookup failures return uniform `"Customer not found."` / `"One or more requested products were not found or are inactive."` messages whether the ID does not exist or belongs to another company.
  - Connection URIs are redacted from all error logs (`sanitizePostgresErrorMessage`).

---

## 3. Production MCP Tools (`src/sales.ts`)

- **`list_orders`** (`readOnlyHint: true`): Keyset cursor pagination (`(order_date DESC, order_id DESC)`) with `fromDate`, `toDate`, `customerId`, `productId`, `status`, and `limit` (1–25) to fit the model context budget.
- **`get_sales_summary`** (`readOnlyHint: true`): Compact totals and breakdowns grouped by `month`, `product`, or `customer` with optional date/status filters.
- **`create_order`** (`readOnlyHint: false`): Strict Zod 4 validation; verifies customer and active products inside `forTenant`, snapshots current `products.catalog_price` into `order_items.unit_price`, and rolls back the entire transaction if any validation or line insert fails.
- Preserved Step 05 tools (`describe_schema`, `answer_business_question`, `compare_designs`) and Step 04 `list_company_members`, all routed through `forTenant`.

---

## 4. Which Check Catches Which Bug (Data Matrix vs. Query Audit)

| Planted / Real Bug | Caught by Data Matrix (RLS-enabled)? | Caught by Query Audit (`src/sales.ts` SQL check)? | Why |
| --- | --- | --- | --- |
| Policy with `WITH CHECK (true)` | **Yes** | No | Cross-tenant `INSERT` succeeds when `WITH CHECK` is `true`; Data Matrix detects the leaked row. |
| Query run outside `forTenant` (missing `set_config`) | **Yes** | **Yes** (`forTenant` check) | Fail-closed RLS returns `0` rows / rejects writes; static/code boundary audit also flags missing `forTenant`. |
| Tool SQL missing `WHERE org_id = $1` | **No** (hidden by RLS!) | **Yes** | Under `FORCE RLS`, Postgres still hides other tenants' rows, so only auditing the queries directly (or running them under `BYPASSRLS`) catches a missing `org_id` filter. |

---

## 5. Verification Status (Local Phase 2/3)

- [x] **`npm.cmd run typecheck`** (`cf workers types && tsc`): Passed (`0` errors).
- [x] **`npx.cmd vitest run --reporter=verbose`**: **17 passed | 3 skipped (20)** (`0` failed). All 17 local auth/OAuth/token/admin/Hyperdrive-routing/RLS-migration-audit/`src/sales.ts`-query-audit/`tools/list` tests passed; the 3 live-Postgres integration suites are gated (`hasRealPostgres()`) until the dedicated `step-06` / `step-06-dev` Neon branches are created in Phase 4/5.
- [x] **`npx.cmd cf build`**: Passed (`840` modules, `548ms`).
- [ ] **Phase 4/5 pending:** Create Neon `step-06` & `step-06-dev` branches, create `learn-mcp-step-06-auth` D1 database, create Cloudflare Hyperdrive config (`"caching": { "disabled": true }`), apply migrations & seed, and run the 3 live-Postgres integration suites.

---

## Reflection

- **What I learned:** How Cloudflare Hyperdrive connection pooling interacts with PostgreSQL Row-Level Security, why transaction-local `set_config('app.tenant_id', $1, true)` and disabled query caching are essential on pooled connections, and how `FORCE ROW LEVEL SECURITY` plus a `NOBYPASSRLS` connector role work alongside application-level `org_id` filters for defense in depth.
- **What was hard and how I got past it:** Handling `FORCE ROW LEVEL SECURITY` cleanly inside `seedCompanySalesData` (which must read `demo-stockroom` template rows and then switch `app.tenant_id` to insert for the target company inside one transaction) and separating Data Matrix checks from query-level `org_id` audits required careful design; keeping one `forTenant` helper and verifying both SQL and policy behavior resolved it cleanly.
- **What I will learn next on my own:** Next I want to verify the full live Data Matrix against the dedicated `step-06` Neon branch and Hyperdrive binding and explore shared vs. dedicated database routing in Step 07.
