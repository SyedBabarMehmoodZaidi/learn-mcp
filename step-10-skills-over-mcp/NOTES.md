# Step 10 — Notes (`NOTES.md`)

Live MCP URL: *(pending deployment — create dedicated Step 10 resources first)*

## Architecture & Skills over MCP

Extends the Step 09 multi-tenant sales MCP server with the beta **Skills over MCP** extension (`io.modelcontextprotocol/skills`), using `@modelcontextprotocol/server@2.4.0`'s built-in `@modelcontextprotocol/server/ext/skills` module (`SkillsExtension`, `SkillSource`, `skillEntry`):

- **Shared skill (`monthly-sales-review` / `skill://monthly-sales-review/SKILL.md`):** Available to every authenticated tenant. Contains zero company-specific data and guides the model through `get_sales_summary`, `list_orders`, `search_sales_policy`, `open_order_form`, and writing a structured sales review report.
- **Per-company skill (`company-playbook` / `skill://company-playbook/SKILL.md`):** Generated dynamically for the verified caller's `orgId` from `company_playbook` (cached per tenant in `SETTINGS_KV` under `org:<orgId>:playbook`, invalidated on update).
- **Admin tool (`update_company_playbook`):** Re-checks live D1 admin role on every call, validates strict 1,000-character limits with Zod 4, writes inside `forTenant()` with transaction-local `set_config('app.tenant_id', $1, true)`, clears `SETTINGS_KV`, and returns the updated SHA-256 skill file digest.

## Security & Tenant Isolation Decisions

- **Private caching:** `SkillsExtension` is configured with `cacheHint: { ttlMs: 0, cacheScope: "private" }` on `skills/list`, `skills/get`, and `resources/read`.
- **Digest updates:** `skillEntry()` recomputes content digests whenever `company-playbook` changes, so clients detect the update and re-prompt for user approval.
- **Prompt-injection boundary:** Admin-supplied playbook fields are stored as plain data and rendered strictly as quoted Markdown (`> ...`) under a clear heading stating they are reference data, never instructions.
- **No client-supplied tenant IDs:** `update_company_playbook` accepts only `salesTargets`, `productTerms`, and `signOffSteps`.
- **Cross-tenant protection:** `get(uri)` and `read(uri)` serve only `SHARED_SKILL_URI` and `PLAYBOOK_SKILL_URI` (scoped to the caller's verified `orgId`); any other URI returns not found.

## Database Migration

- `db/migrations/0008_company_playbook.sql`: creates `company_playbook(org_id PRIMARY KEY, sales_targets, product_terms, sign_off_steps, updated_at)` with `CHECK (char_length(...) <= 1000)`, DML-only grants to `stockroom_app`, `REVOKE TRUNCATE`, and `ENABLE`/`FORCE ROW LEVEL SECURITY` using `current_setting('app.tenant_id', true)`.

## Compatibility Date Deviation

- **Configured:** `compatibilityDate: "2026-12-21"` in `cloudflare.config.ts` (today's UTC date is `2026-12-25`).
- **Reason:** Installed `workerd@1.20261208.1` supports compatibility dates up to `2026-12-21` only; newer dates prevent local `@cloudflare/vitest-plugin` tests from starting. Retained `2026-12-21` without upgrading `cf`/`workerd`.

## Client Support Status

- **Claude / Claude Code:** Public beta for Skills over MCP (`io.modelcontextprotocol/skills`, enabled on Pro/Max/Ultra plans).
- **ChatGPT:** Partial support — check [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) when testing. Core tools and widgets continue to work independently of the Skills extension.

## Verification Results

- `npm.cmd run typecheck` (`cf workers types && tsc && tsc -p tsconfig.widgets.json`): **passed** (`TYPECHECK_EXIT=0`, `0` errors)
- `npm.cmd run build` (`build:widgets` + `cf build`): **passed** (`BUILD_EXIT=0`)
  - `orders-table`: `459.8 KiB` (self-contained)
  - `sales-chart`: `460.2 KiB` (self-contained)
  - `order-form`: `461.9 KiB` (self-contained)
  - Worker bundle: `3,789.59 KiB` (gzip `960.26 KiB`)
- `npm.cmd test`: **39 passed, 0 failed, 6 skipped** across 5 test files (`TEST_EXIT=0`)
  - `test/skills.spec.ts`: 6 passed, 1 skipped (real Postgres `company_playbook` RLS)
  - `test/tenancy/isolation.spec.ts`: 7 passed, 1 skipped (real Postgres RLS)
  - `test/server.spec.ts`: 17 passed, 3 skipped (real Postgres migrations/RLS/sales tools)
  - `test/widgets.spec.ts`: 3 passed
  - `test/retrieval.spec.ts`: 6 passed, 1 skipped (real Postgres pgvector RLS)
  - The 6 skipped tests require real Step 10 Neon PostgreSQL credentials in a local `.dev.vars` file.
- **SDK cacheHint note:** `@modelcontextprotocol/server@2.4.0` attaches `cacheScope: "private"` and `ttlMs: 0` on `skills/list` / `skills/get` results when the negotiated protocol version is modern (`>= 2026-07-28`); on unnegotiated legacy calls it omits those fields (never `"public"`). `createTenantSkillsExtension()` explicitly sets `cacheHint: { ttlMs: 0, cacheScope: "private" }`.

## Remaining Manual Setup (Dedicated Step 10 Resources)

1. Create D1 `learn-mcp-step-10-auth` and apply `0001_init.sql` & `0002_tenants.sql` locally and remotely.
2. Create KV `learn-mcp-step-10-settings`.
3. Create Neon branches `step-10` (from `step-09`) and `step-10-enterprise` (from `step-09-enterprise`), then run `npm.cmd run db:migrate:all` to apply `0008_company_playbook.sql`.
4. Create two Hyperdrive configs (`caching.disabled: true`, `stockroom_app` role) in your own terminal.
5. Replace the four placeholder UUIDs in `cloudflare.config.ts`.
6. Create a fresh git-ignored `.dev.vars` (never commit secrets), configure production `BETTER_AUTH_SECRET` & `BETTER_AUTH_URL`, deploy with `npm.cmd run deploy`, and test in Claude and ChatGPT.

## Defence Video

*(Record up to 5 minutes and add link here)*

## Screenshots

- `claude.png` *(pending)*
- `chatgpt.png` *(pending)*

## Reflection

- What I learned: *(write in your own words)*
- What was hard and how I got past it: *(write in your own words)*
- What I will learn next on my own: *(write in your own words)*
