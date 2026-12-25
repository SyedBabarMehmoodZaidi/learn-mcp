# Step 09 — Notes (`NOTES.md`)

Live MCP URL: `https://learn-mcp-step-09.babar-learn-mcp.workers.dev/mcp`

## Summary

Adds three portable, self-contained React MCP Apps widgets (`@modelcontextprotocol/ext-apps@2.2.0` on MCP SDK v2) to the Step 08 multi-tenant sales server, with zero client-specific APIs (`window.openai` is not used):

- **`OrdersTable`** (`ui://stockroom/orders-table.html`) — linked to `list_orders`. Shows status text badges (not color alone), formatted totals, and a **Next page** button that calls `list_orders` back through the host with the cursor.
- **`SalesChart`** (`ui://stockroom/sales-chart.html`) — linked to `get_sales_summary`. Shows KPI totals (Revenue, Orders, Units), accessible revenue bars, and group-by buttons (`month`, `product`, `customer`) calling `get_sales_summary` via the host.
- **`OrderForm`** (`ui://stockroom/order-form.html`) — linked to the new read-only `open_order_form` helper tool, which loads the signed-in company's customers and active products under `forTenant()`. Submitting the form calls `create_order` back through the host so server-side validation, RLS, and caller authorization always run.

All three tools still return plain-text JSON and `structuredContent` as fallback for clients that do not render MCP Apps.

## Widget Build Pipeline

- `npm run build:widgets` (`scripts/build-widgets.mjs`) bundles each widget with Vite + `@vitejs/plugin-react` + `vite-plugin-singlefile`, verifies there are no external `<script>` or `<link>` URLs, and outputs `src/widgets-generated.ts`.
- `npm run build` and `npm run deploy` run `npm run build:widgets` first.
- Default block-all CSP (`connectDomains: []`, `resourceDomains: []`, `baseUriDomains: []`) is attached to every `ui://` resource.
- Styling uses host CSS variables (`useHostStyleVariables`, `useHostFonts`, `useDocumentTheme`) with light/dark fallbacks and `safeAreaInsets` padding.

## Prompts to Test Widget Selection

- **OrdersTable:** *"Show me our recent orders in a table."*
- **SalesChart:** *"Show me a sales chart grouped by month for paid orders."*
- **OrderForm:** *"Open a form so I can create a new order."*

## Verification Results

- **Build (`npm.cmd run build` = `build:widgets` + `cf build`):** passed (`orders-table` `459.8 KiB`, `sales-chart` `460.2 KiB`, `order-form` `461.9 KiB`, Worker `3,714.30 KiB` / gzip `938.37 KiB`).
- **Typecheck (`npm.cmd run typecheck`):** passed (`0` errors across Worker + widgets).
- **Tests (`npx.cmd vitest run --no-file-parallelism`):** **38/38 passed** (`test/server.spec.ts` 20/20, `test/tenancy/isolation.spec.ts` 8/8, `test/widgets.spec.ts` 3/3, `test/retrieval.spec.ts` 7/7 — including real Neon Postgres RLS, migration idempotency, and pgvector isolation).
- **Seed & RLS check (`bkVlx3iV19HuPTk4mtv1RIxKkxNq5fSt`):** seeded via `npm.cmd run db:seed -- --org bkVlx3iV19HuPTk4mtv1RIxKkxNq5fSt` (`categories: 4`, `customers: 6`, `products: 8` active, `orders: 22`, `order_items: 31`, `staging.flat_sales: 29`). Verified under `stockroom_app` that cross-tenant reads return `0` rows and unset `app.tenant_id` fails closed (`0` rows).
- **Production deployment:** `https://learn-mcp-step-09.babar-learn-mcp.workers.dev` (Version ID `21ace7ee-7264-4b84-9f2d-2a0d4fc5274d`). `POST /mcp` returns `401` with `WWW-Authenticate` pointing to `/.well-known/oauth-protected-resource/mcp`; OAuth metadata endpoints and `/login` return `200`.

## Dedicated Step 09 Resources

- D1 `learn-mcp-step-09-auth`: `ee30f16e-9353-44a5-aff2-0a88791d50fe` (`0001_init.sql` & `0002_tenants.sql` applied locally and remotely)
- KV `learn-mcp-step-09-settings`: `f3ce5816d5084c69be44e05aae13e834`
- Hyperdrive `learn-mcp-step-09-shared`: `f444f93c728a443aba09756ecd57bd68` (`caching.disabled: true`)
- Hyperdrive `learn-mcp-step-09-enterprise`: `8d614cd551ac48c9aebda67e5b0c55de` (`caching.disabled: true`)
- Neon branches: `step-09` and `step-09-enterprise` (all 7 migrations applied)

## Screenshots

- `claude.png` *(pending — capture after rendering a widget in Claude)*
- `chatgpt.png` *(pending — capture after rendering a widget in ChatGPT)*

## Reflection

- What I learned: I learned how to build self-contained React MCP Apps widgets with `@modelcontextprotocol/ext-apps`, serve them as `ui://` resources with strict CSP, and wire widget actions (`Next page`, group-by, and `OrderForm` submit) back through the host to authenticated server tools.
- What was hard and how I got past it: Getting the shared Hyperdrive password aligned with `stockroom_app` and fixing the Node module import in `db/seed.ts` took extra debugging, and adding a read-only `open_order_form` tool made the order form cleanly load tenant-scoped dropdowns before calling `create_order`.
- What I will learn next on my own: I want to learn how to compose reusable MCP Skills over MCP and test richer widget interactions and accessibility across both Claude and ChatGPT.
