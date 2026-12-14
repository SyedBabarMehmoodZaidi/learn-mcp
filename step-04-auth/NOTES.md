# Step 04 - Adding Authorization with Better Auth and D1

Live MCP Server: https://learn-mcp-step-04.babar-learn-mcp.workers.dev/mcp

## Implementation Summary

Step 04 adds OAuth 2.1 + OpenID Connect authentication and multi-tenant organization authorization to the remote Notes MCP server using Better Auth (`1.7.30`), `@better-auth/mcp` (`1.7.30`), Cloudflare D1 (`AUTH_DB`), and Workers KV (`NOTES`).

Key components:
- `src/auth.ts`: Configures Better Auth against Cloudflare D1 (`env.AUTH_DB`) with `emailAndPassword`, `jwt()`, `organization({ allowUserToCreateOrganization: true, creatorRole: "admin" })`, and `mcp()` (`resource: ${baseURL}/mcp`, `loginPage: "/login"`, `consentPage: "/consent"`, `postLogin: { page: "/select-organization", ... }`).
- `src/tenant.ts`: Centralizes D1 membership/role queries (`getMembership`, `getUserOrganizations`, `listOrganizationMembers`), comma-separated role parsing (`hasAdminRole`), and tenant KV key helpers (`tenantNotePrefix`, `tenantNoteKey`).
- `src/pages.ts`: Renders HTML-escaped, `no-store`, clickjacking-protected `/login`, `/select-organization`, and `/consent` pages with server-side `verifyOAuthQueryParams` signature validation.
- `src/index.ts`: Routes `/api/auth/*` and `/.well-known/*` to `auth.handler(request)`, protects `/mcp` with `requireMcpAuth`, verifies `sub`, `org_id`, and live D1 membership on every request, and registers `list_company_members`.
- `src/notes.ts`, `src/resources.ts`, `src/prompts.ts`: Scope all KV reads/writes/lists and MCP resources/prompts to the verified `org:<orgId>:user:<userId>:note:<noteId>` namespace.

## Architecture and Authentication Flow

1. Unauthenticated `POST /mcp` receives HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="<baseURL>/.well-known/oauth-protected-resource/mcp"`.
2. MCP clients discover authorization server metadata at `/.well-known/oauth-authorization-server/api/auth` (issuer `<baseURL>/api/auth`), register via `POST /api/auth/oauth2/register`, and start PKCE authorization at `GET /api/auth/oauth2/authorize`.
3. Unauthenticated users redirect to `/login`, where email/password signup (`POST /api/auth/sign-up/email`) or login (`POST /api/auth/sign-in/email`) sets a session cookie.
4. On first signup (`databaseHooks.user.create.after`), Better Auth creates a personal organization (`<Name>'s Company`) and assigns the creator `"admin"` in `member`. Repeated sign-ins never duplicate personal companies.
5. `databaseHooks.session.create.before` auto-selects `activeOrganizationId` only when the user belongs to one organization. Users belonging to multiple organizations are routed via `postLogin` to `/select-organization` to explicitly select a company before `/consent`.
6. `/consent` displays the client, requested scopes, and active organization (`consentReferenceId: organizationId`), then calls `POST /api/auth/oauth2/consent`.
7. `customAccessTokenClaims` verifies D1 membership for the consented `referenceId` and embeds `org_id` in the signed JWT access token.
8. Every `/mcp` request verifies signature, issuer, audience (`<baseURL>/mcp`), expiry, and `azp` via `requireMcpAuth`, then queries D1 `member` (`WHERE userId = ? AND organizationId = ?`) for live membership and role.

## D1 Schema and Migration Summary

- Migration file: `migrations/0001_init.sql` (generated directly from Better Auth's Kysely SQLite migration compiler for core + `jwt()` + `organization()` + `mcp()`).
- Tables: `user`, `session` (with `activeOrganizationId`), `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, `oauthClient`, `oauthResource`, `oauthClientResource`, `oauthRefreshToken`, `oauthAccessToken`, `oauthConsent`, `oauthClientAssertion`, plus Better Auth indexes.
- Applied locally via `npx cf d1 migrations apply fb2bf6d4-ed48-44c4-8fbd-dca5efdabe6a --local` and remotely to `learn-mcp-step-04-auth` (`fb2bf6d4-ed48-44c4-8fbd-dca5efdabe6a`) with no pending migrations.

## Tenant Isolation Strategy

- Every Workers KV note key uses `org:<orgId>:user:<userId>:note:<noteId>`, constructed exclusively from server-side verified `TenantContext`.
- No MCP tool, resource, or prompt accepts `userId` or `organizationId` as input.
- `list_notes` and `resources/list` pass `prefix: "org:<orgId>:user:<userId>:note:"` to `env.NOTES.list(...)`.
- `get_note`, `delete_note`, and `resources/read` construct the full tenant-prefixed key before reading/deleting KV.

## Admin Authorization Strategy

- `list_company_members` accepts no arguments (`z.object({})`), queries only `context.organizationId`, and re-queries `member` in D1 on every invocation (`hasAdminRole(liveMembership.role)`).
- Non-admin members receive an explicit `isError: true` authorization error (`Forbidden (403): Admin access required to list company members.`).
- Only `userId`, display `name`, and `role` are returned (no `email`, password hashes, or session data).
- Role demotion and membership removal in D1 take effect immediately on the next request without waiting for token expiry.

## CIMD vs DCR Decision and Security Limitations

- `@better-auth/cimd` (`1.7.30`) requires a `fetchClientMetadataResource` transport that resolves hostnames once, rejects RFC 6890 special-use IP ranges, pins the validated IP on the outbound connection (preventing DNS rebinding), and refuses redirects while permitting HTTP `304` revalidation.
- Its built-in Node transport (`@better-auth/cimd/node`) relies on `node:dns/promises` (`lookup`) and `node:https` (`request` with custom `lookup` IP pinning + `servername` SNI). Standard Cloudflare Workers `fetch()` performs DNS and TLS at Cloudflare's edge and does not expose resolve-once IP pinning or socket-level DNS rebinding prevention. Wrapping `fetch()` would be vulnerable to TOCTOU/DNS rebinding.
- Therefore, CIMD is intentionally **not** enabled with an insecure custom `fetch` wrapper. Instead, the server enables Better Auth's supported Dynamic Client Registration (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`, `clientRegistrationDefaultApplicationType: "infer"`), which works reliably and safely in Cloudflare Workers.
- **Enterprise-Managed Authorization note:** Better Auth `1.7.30` `@better-auth/mcp` supports OAuth 2.1 + OIDC + DPoP; Enterprise-Managed Authorization (ID-JAG token exchange) is not built into this step.

## Verification and Test Results

- `npm.cmd run typecheck` (`cf workers types && tsc`): passed (0 errors).
- `npx tsc -p test/tsconfig.json --noEmit`: passed (0 errors).
- `npx vite build`: passed (`dist`/`.cloudflare` bundle built in 449ms).
- `npm.cmd run deploy`: deployed Worker `learn-mcp-step-04` to `https://learn-mcp-step-04.babar-learn-mcp.workers.dev` with `AUTH_DB`, `NOTES`, `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL` configured as Worker bindings/secrets.
- Live endpoint verification (`https://learn-mcp-step-04.babar-learn-mcp.workers.dev`):
  - `GET /.well-known/oauth-protected-resource/mcp` -> `200 application/json` (`resource: https://learn-mcp-step-04.babar-learn-mcp.workers.dev/mcp`, `Access-Control-Allow-Origin: *`).
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200 application/json` (`issuer: https://learn-mcp-step-04.babar-learn-mcp.workers.dev/api/auth`, `registration_endpoint: .../api/auth/oauth2/register`, `Access-Control-Allow-Origin: *`).
  - `GET /api/auth/jwks` -> `200 application/json` (active EdDSA public key returned).
  - `GET /login` -> `200 text/html; charset=utf-8`.
  - `POST /mcp` (unauthenticated) -> `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.babar-learn-mcp.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `POST /mcp` (invalid bearer token) -> `401` with `error="invalid_token"`.
- `npm.cmd run test` (`vitest run` in isolated Miniflare with `remoteBindings: false` and `TEST_MIGRATIONS` applied to local test D1): **15/15 passed** across:
  - User signup, personal company creation, admin membership, repeated-login non-duplication.
  - OAuth protected resource & authorization server metadata, tampered query signature rejection, multi-organization selection (`postLogin` -> `/select-organization` -> `/consent` -> token).
  - Unauthenticated 401 + `WWW-Authenticate` challenge, invalid/forged JWT 401, wrong-audience 401, expired JWT 401.
  - Authenticated `create_note`, `get_note`, `list_notes`, `delete_note`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`.
  - Cross-user same-org isolation, cross-org isolation, member denial on `list_company_members`, admin access on `list_company_members`, and immediate enforcement of D1 role demotion and membership removal.

## Local Setup Commands

```powershell
cd step-04-auth
npm.cmd install
Copy-Item .dev.vars.example .dev.vars   # replace BETTER_AUTH_SECRET with a random 32-byte hex secret
npx cf d1 migrations apply fb2bf6d4-ed48-44c4-8fbd-dca5efdabe6a --local
npm.cmd run typecheck
npm.cmd run test
npm.cmd run dev
```

## Manual Cloudflare Secrets, Remote Migration, and Deployment

Run these manually in your terminal (never paste secret values into AI chat):

1. Apply D1 migrations to remote D1:
   `npx cf d1 migrations apply fb2bf6d4-ed48-44c4-8fbd-dca5efdabe6a`
2. Configure production secrets:
   `npx cf workers secrets update BETTER_AUTH_SECRET`
   `npx cf workers secrets update BETTER_AUTH_URL`
3. Deploy Worker:
   `npm.cmd run deploy`

## Claude and ChatGPT MCP Client Instructions

- **Claude (`claude.ai` / Claude Desktop):** Add a custom remote connector pointing to your deployed `https://<worker>.<subdomain>.workers.dev/mcp` URL, complete OAuth sign-in/consent in the browser, and verify `list_notes`, `create_note`, and `list_company_members`.
- **ChatGPT (custom MCP server):** Add the deployed `/mcp` URL as a custom MCP server, complete OAuth sign-in/consent, and verify per-user note isolation. (Note: ChatGPT uses CIMD at `https://chatgpt.com/oauth/client.json` unless DCR fallback is used; document any client-specific behavior observed during manual testing.)

## Final Submission

### 1. Production Deployment
- **Worker URL:** `https://learn-mcp-step-04.babar-learn-mcp.workers.dev`
- **MCP endpoint:** `https://learn-mcp-step-04.babar-learn-mcp.workers.dev/mcp`

### 2. Testing Evidence
- **Vitest:** 15/15 passed (`npm.cmd run test`).
- **TypeScript typecheck:** passed (`npm.cmd run typecheck`).
- **Production build:** passed (`npx vite build`).
- **Claude integration:** `create_note`, `list_notes`, `get_note`, and `list_company_members` tested successfully.
- **ChatGPT integration:** all 5 requested checks passed.
- **Note on `delete_note`:** confirmed available, not executed during live client testing.

### 3. Screenshots
- `claude.png` (present in `step-04-auth/`)
- `chatgpt.png` (present in `step-04-auth/`)

### 4. Defence Video
- **Defence video link:** `<PLACEHOLDER: add up to 5-minute project defence video URL here>`

### 5. Known Limitation
- Secure CIMD DNS/IP pinning cannot be implemented with standard Cloudflare Workers `fetch()` (and `@better-auth/cimd/node` relies on Node-specific `node:dns/promises` + `node:https` IP pinning), so CIMD is intentionally not enabled with an insecure `fetch` wrapper; Better Auth Dynamic Client Registration is used as the supported safe fallback (see [CIMD vs DCR Decision and Security Limitations](#cimd-vs-dcr-decision-and-security-limitations) above).

## Reflection

- **What I learned:** I learned how to build an authenticated MCP server using Better Auth, OAuth, D1, and organization-based access control.
- **What was hard and how I got past it:** Connecting OAuth authentication and securing organization-level note access was challenging, but I worked through it by testing and debugging each part.
- **What I will learn next on my own:** I want to learn more about secure OAuth client registration, multi-user authorization, and production MCP deployments.
