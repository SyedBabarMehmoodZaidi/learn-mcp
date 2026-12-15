# Step 05 — Relational Databases and Normal Forms with Neon

- **Live `/mcp` Endpoint:** https://learn-mcp-step-05.babar-learn-mcp.workers.dev/mcp
- **Worker URL:** https://learn-mcp-step-05.babar-learn-mcp.workers.dev
- **Worker Name:** `learn-mcp-step-05`
- **Auth Database (Cloudflare D1):** `learn-mcp-step-05-auth` (`c199c2b6-b264-42b1-9893-438253c1bc5d`)
- **Business Database (Neon Postgres):** Connected via `pg.Client` (`DATABASE_URL` secret / `.dev.vars` locally) on the `step-05` branch (`ep-dry-river-beoa155c`)

---

## 1. Architecture & Connection Strategy

- **Identity stays in D1:** Better Auth + `@better-auth/mcp` + D1 (`AUTH_DB`) manage user signup, password hashing, sessions, companies (`organization`), roles (`member`), and OAuth 2.1 tokens.
- **Business data in Neon Postgres:** The KV `NOTES` binding from Steps 02–04 is replaced by PostgreSQL tables queried through `pg.Client` ([src/db.ts](src/db.ts)) using `nodejs_compat` in Cloudflare Workers.
- **Socket safety:** Every `pg.Client` attaches a client `error` listener (`client.on("error", ...)`) that logs sanitized messages (redacting any Postgres URI) so dropped serverless connections do not crash Worker requests as unhandled exceptions.
- **Fixed parameterized SQL only:** The three read-only MCP tools (`describe_schema`, `answer_business_question`, `compare_designs`) never accept SQL strings from the model. All tenant queries bind the caller's Better Auth `organizationId` (re-verified against D1 per request) as `$1`.

---

## 2. Walkthrough: From `staging.flat_sales` to 1NF → 2NF → 3NF

### Stage 0 — `staging.flat_sales` ([0001_staging_flat_sales.sql](db/migrations/0001_staging_flat_sales.sql))
An unnormalized spreadsheet import containing a full year (`2025-01` to `2025-12`) of sales lines for `demo-stockroom`, exhibiting classic relational anomalies:
- **1NF violations:** `ord-1008` (`'prod-keyboard, prod-mouse'`) and `ord-1015` (`'prod-dock, prod-webcam'` / `'Hardware, Accessories'`) pack multiple products and categories into single comma-separated cells.
- **Update anomaly:** Customer `cust-nadia` (`Nadia Khan`) has early orders in `Lahore` and later orders in `Karachi` because old rows were not updated when she moved.
- **Product/Tax drift:** `prod-dock` appears under both `'USB-C Dock (Legacy)'` and `'USB-C Pro Dock'`, and `Accessories` carries conflicting tax rates (`0.1000` vs `0.1200`).
- **Insert & Delete anomalies:** You cannot register a new product or category without creating an order row, and deleting the sole order for a product destroys its catalog details.

### Stage 1 — First Normal Form (1NF) ([0002_first_normal_form.sql](db/migrations/0002_first_normal_form.sql))
- **Rule:** Every cell must hold a single atomic value, with no repeating groups or comma-separated lists, and every row must have a unique key.
- **Columns that broke 1NF:** `product_id`, `product_name`, and `category_name` in `staging.flat_sales`.
- **Change:** Expanded multi-product rows into individual atomic order lines in `staging.sales_1nf` keyed by `(org_id, order_id, line_number)` with `CHECK (product_id NOT LIKE '%,%')`.

### Stage 2 — Second Normal Form (2NF) ([0003_second_normal_form.sql](db/migrations/0003_second_normal_form.sql))
- **Rule:** In a table with a composite primary key `(org_id, order_id, line_number)`, every non-key attribute must depend on the **entire** key, not only part of it (`order_id`, `customer_id`, or `product_id`).
- **Columns that broke 2NF:**
  - `order_date` and `order_status` depend only on `(org_id, order_id)`.
  - `customer_id`, `customer_name`, `customer_email`, `customer_city` depend only on `(org_id, customer_id)`.
  - `product_name`, `category_name`, `category_tax_rate`, `catalog_unit_price` depend only on `(org_id, product_id)`.
- **Change:** Extracted `customers` (resolving Nadia Khan to her authoritative city `Karachi`) and `orders` (referencing `customers` via composite foreign key `(org_id, customer_id)`), separating order headers from line-item facts.

### Stage 3 — Third Normal Form (3NF) + Deliberate `unit_price` Snapshot ([0004_third_normal_form.sql](db/migrations/0004_third_normal_form.sql))
- **Rule:** No non-key column may depend transitively on another non-key column.
- **Columns that broke 3NF:** `category_tax_rate` depends on `category_name` rather than directly on `product_id`.
- **Change:** Extracted `categories` `(org_id, category_id, name, tax_rate)` and linked `products` to `categories` via `(org_id, category_id)`. Finalized `order_items` `(org_id, order_id, line_number, product_id, quantity, unit_price)`.
- **Deliberate copy on purpose (`order_items.unit_price`):** Although storing `unit_price` on `order_items` looks redundant alongside `products.catalog_price`, keeping the price paid at the moment of sale ensures later catalog price increases (e.g., Mechanical Keyboard moving from `$110` to `$120`, USB-C Pro Dock from `$120` to `$130`) never rewrite historical invoice revenue.

---

## 3. Entity-Relationship Diagram (Multi-Tenant 3NF)

```mermaid
erDiagram
  CATEGORIES {
    text org_id PK
    text category_id PK
    text name UK
    numeric tax_rate
  }
  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email UK
    text city
  }
  PRODUCTS {
    text org_id PK
    text product_id PK
    text category_id FK
    text sku UK
    text name
    numeric catalog_price
    boolean active
  }
  ORDERS {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  ORDER_ITEMS {
    text org_id PK
    text order_id PK,FK
    integer line_number PK
    text product_id FK
    integer quantity
    numeric unit_price
  }

  CATEGORIES ||--o{ PRODUCTS : "has (org_id, category_id)"
  CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
  ORDERS ||--|{ ORDER_ITEMS : "contains (org_id, order_id)"
  PRODUCTS ||--o{ ORDER_ITEMS : "sold_on (org_id, product_id)"
```

---

## 4. Constraints & Multi-Tenant Isolation

- Every table includes `org_id` at the start of its `PRIMARY KEY`, and every `FOREIGN KEY` includes `org_id` with `ON DELETE RESTRICT`, preventing cross-tenant references or accidental deletion of customers/products with order history.
- `NOT NULL`, `CHECK` (`tax_rate BETWEEN 0 AND 1`, `catalog_price > 0`, `quantity > 0`, `unit_price > 0`, `status IN ('paid','pending','cancelled','refunded')`), and tenant-scoped `UNIQUE` constraints (`(org_id, email)`, `(org_id, name)`, `(org_id, sku)`, `(org_id, order_id, product_id)`) enforce rules in Postgres regardless of caller.
- Seeding (`npm.cmd run db:seed -- --org <orgId>` or `--email <email>`) verifies the target `organizationId` against Better Auth's D1 `AUTH_DB` before copying template data from `demo-stockroom`.

---

## 5. Verification, Seeding, and Submission Status

- [x] **TypeScript typecheck** (`npm.cmd run typecheck`): Passed (`0` errors across `src/`, `db/`, and configs).
- [x] **End-to-end tests** (`npx.cmd vitest run --reporter=verbose` against Miniflare D1 and real Neon Postgres): **17/17 passed** (`0` failed), covering auth/OAuth/PKCE, token validation, admin role enforcement, idempotent SQL migrations, Postgres constraints (`NOT NULL`, `CHECK`, `UNIQUE`, composite `(org_id, ...)` foreign keys, `ON DELETE RESTRICT`), `describe_schema`, all 10 `answer_business_question` queries, all 5 `compare_designs` aspects, and cross-organization tenant isolation.
- [x] **Production deployment** (`npm.cmd run deploy`): Deployed `learn-mcp-step-05` with remote secrets (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL`) configured; verified `GET /` (`302` → `/login`), `GET /login` (`200`), and unauthenticated `POST /mcp` (`401` with `WWW-Authenticate` resource metadata).
- [x] **Neon migrations & seeding:** Applied migrations `0001`–`0004` (`schema_migrations`) and seeded verified Better Auth organization `0An31E9fG4rCgOsNo5WoCShdriH5D2Vq` (`29` `staging.flat_sales`, `4` `categories`, `6` `customers`, `8` `products`, `22` `orders`, `31` `order_items`).
- [ ] Test live server in **Claude** and **ChatGPT** and save `claude.png` and `chatgpt.png` screenshots.
- [ ] Review diff, commit, tag `step-05-done`, and push in **GitHub Desktop**.

---

## Reflection

- **What I learned:** I learned how to move business data out of KV into a real Neon Postgres relational database using `pg.Client`, design 1NF → 2NF → 3NF schemas through numbered migrations, keep `order_items.unit_price` as an intentional historical copy, and expose read-only, tenant-scoped MCP tools backed by fixed parameterized SQL rather than model-written SQL.
- **What was hard and how I got past it:** Configuring `pg` inside Cloudflare Workers and Miniflare Vitest (`nodejs_compat`, Vite SSR optimizer externalizing Node built-ins, `client.on("error")` handling for socket teardown, and fixing direct `/login` UX so a successful sign-in shows the active company and `/mcp` URL instead of reloading an empty form) took careful debugging, and verifying each fix against real Neon Postgres and D1 resolved every issue cleanly.
- **What I will learn next on my own:** Next I want to explore Cloudflare Hyperdrive connection pooling, PostgreSQL Row-Level Security (RLS), and safe transactional write tools for Step 06.
