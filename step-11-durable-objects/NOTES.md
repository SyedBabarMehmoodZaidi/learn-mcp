https://learn-mcp-step-11.babarzaidi1122.workers.dev/mcp

# Step 11 — Notes (`NOTES.md`)

## Architecture & Durable Objects Design

Extends the Step 10 multi-tenant sales MCP server with a SQLite-backed **`UserState` Durable Object** while keeping the `/mcp` handler stateless (`createMcpHandler`):

- **Durable Object (`src/user-state.ts`):**
  - Exported and bound in `cloudflare.config.ts` via `exports.UserState = exports.durableObject({ storage: "sqlite" })` and `USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" })`.
  - Always addressed via `tenantObjectName(context)` (`org:<orgId>:user:<userId>`) derived strictly from verified OAuth/D1 context — never from tool input.
  - Because every request for a given `org:<orgId>:user:<userId>` routes to one Durable Object instance, reads and writes are strongly consistent even under simultaneous tool calls.
- **Draft Order Lifecycle (`src/drafts.ts`):**
  - `add_to_draft` (write, rate-limited): creates/updates draft metadata (`customerId`, `orderDate`, `status`) and merges duplicate `productId` quantities; refreshes the 24-hour alarm on every touch.
  - `view_draft` (read-only): returns the caller's active draft or `{ hasDraft: false, draft: null }`.
  - `clear_draft` (write, rate-limited, destructive): deletes the draft and cancels its expiry alarm.
  - `submit_draft` (write, rate-limited, idempotent by `draftId`): validates the draft, saves the order atomically to Neon via `forTenant` + `runCreateOrder` (with `client_draft_id` idempotency), and clears the draft **only after** the database commit succeeds.
- **Per-User Rate Limiting:**
  - Enforces an exact sliding-window limit of **20 write tool calls per minute per user** inside `UserState`.
  - Checked at the start of every write tool (`add_to_draft`, `clear_draft`, `submit_draft`, `create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `update_company_playbook`).
  - When exceeded, returns a clear recoverable error including `retryAfterSeconds` and `retryAtIso`.
- **24-Hour Alarm Cleanup:**
  - `alarm()` deletes drafts left untouched for 24 hours (and reschedules if the draft was updated before the alarm fired).

## Database Migrations

- **D1 (`learn-mcp-step-11-auth` / `9b6277ad-6280-4c3e-8b77-0d2f201d944c`):** `0001_init.sql` and `0002_tenants.sql` applied remotely (no pending migrations).
- **Neon (`step-11` and `step-11-enterprise`):** `npm.cmd run db:migrate:all` applied `0009_draft_order_idempotency.sql` to both branches (8 earlier migrations skipped). Adds nullable `orders.client_draft_id` with a unique partial index `(org_id, client_draft_id) WHERE client_draft_id IS NOT NULL` so retrying `submit_draft` cannot create duplicate orders.

## Compatibility Date Deviation

- **Configured:** `compatibilityDate: "2026-12-21"` in `cloudflare.config.ts`.
- **Reason:** Installed `workerd@1.20261208.1` supports compatibility dates up to `2026-12-21` only; newer dates prevent local `@cloudflare/vitest-plugin` tests from starting.

## Provisioned Step 11 Resources (Second Cloudflare Account)

Migrated Step 11 to a dedicated second Cloudflare account (`8567990ff32fcc5f9313cbe1291ce1ea`, CLI profile `step-11`) because the original account reached the 10-Hyperdrive free-tier limit:

- D1 `learn-mcp-step-11-auth`: `9b6277ad-6280-4c3e-8b77-0d2f201d944c` (`WEUR`, migrations applied)
- KV `learn-mcp-step-11-settings`: `c800e154c52747e9b10aae10700a0fdc`
- Hyperdrive `learn-mcp-step-11-shared`: `7fd18d38dade40f68145070d7651f2b9` (`stockroom_app`, direct, `caching.disabled: true`)
- Hyperdrive `learn-mcp-step-11-enterprise`: `6c15adc6bd434e949eca99852691ce53` (`stockroom_app`, direct, `caching.disabled: true`)

## Production Deployment & Verification Summary

- **Worker deployed successfully:** `learn-mcp-step-11` at `https://learn-mcp-step-11.babarzaidi1122.workers.dev` (Version ID: `8f1dc5dd-d14f-4f00-bd89-fbcb72f2efb2`, Upload: `4537.86 KiB` / gzip `1095.18 KiB`, Startup: `102 ms`).
- **Live `/mcp` unauthenticated check:** `GET /mcp` returned **HTTP `401`** with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-11.babarzaidi1122.workers.dev/.well-known/oauth-protected-resource/mcp"`.
- **OAuth discovery check:** `GET /.well-known/oauth-authorization-server/api/auth` returned **HTTP `200`** with valid JSON metadata (`issuer: https://learn-mcp-step-11.babarzaidi1122.workers.dev/api/auth`).
- **`UserState` Durable Object deployed:** Created and bound as `env.USER_STATE` (SQLite storage).
- **Local verification:**
  - `npm.cmd run typecheck`: **passed** (`0` errors)
  - `npm.cmd run build`: **passed** (all 3 widgets + Worker bundle)
  - `npx.cmd vitest run --no-file-parallelism`: **49 passed, 0 failed, 0 skipped** across 6 test files:
    - `test/server.spec.ts`: 20/20 passed
    - `test/tenancy/isolation.spec.ts`: 8/8 passed
    - `test/retrieval.spec.ts`: 7/7 passed
    - `test/skills.spec.ts`: 7/7 passed
    - `test/widgets.spec.ts`: 3/3 passed
    - `test/durable-objects.spec.ts`: 4/4 passed

## Defence Video

*(Add link here)*

## Screenshots

- `claude.png` *(pending)*
- `chatgpt.png` *(pending)*

## Reflection

- **Per-user Durable Object state:** Keeping the `/mcp` request handler stateless while moving short-lived per-user state into a SQLite-backed `UserState` Durable Object gives strong consistency for multi-call workflows. Because every request for the same user instance executes in a single-threaded object, concurrent tool calls cannot overwrite each other's draft items or bypass counters.
- **Tenant isolation:** Keying each Durable Object by `org:<orgId>:user:<userId>` from verified OAuth/D1 identity ensures that even the same user belonging to two different companies gets completely separate drafts and rate-limit windows. Combining this with PostgreSQL RLS (`set_config('app.tenant_id', ..., true)`) keeps both hot ephemeral state and persistent business data strictly isolated per tenant.
- **Rate limiting:** Enforcing a sliding-window limit of 20 write calls per minute inside the Durable Object proved much more reliable than eventually consistent stores like KV. Concurrent bursts are serialized against one source of truth and return actionable `retryAfterSeconds` / `retryAtIso` feedback without failing silently.
- **Draft lifecycle:** Refreshing a 24-hour Durable Object alarm on every draft modification automatically cleans up abandoned drafts without external cron jobs, while clearing the draft only after the Neon commit succeeds — paired with `client_draft_id` idempotency — guarantees retries of `submit_draft` neither lose user work nor create duplicate orders.
