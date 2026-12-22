# Step 07 - Multi-Tenant MCP Servers and Databases

- **Live /mcp Endpoint:** https://learn-mcp-step-07.babar-learn-mcp.workers.dev/mcp
- **Worker Name:** learn-mcp-step-07
- **Deployment Version:** 5a8a6457-62f0-463e-83ee-d5c2f7567bcc
- **OAuth Discovery:** HTTP 200
- **Unauthenticated /mcp request:** HTTP 401 (expected)
- **Architecture Decision Record:** TENANCY.md

## Reflection

- **What I learned:** Hybrid multi-tenancy, PostgreSQL RLS, dedicated enterprise databases, D1 tenant routing, and tenant-scoped KV caching.
- **What was hard:** Configuring Neon branches, Hyperdrive bindings, production secrets, and deployment.
- **What I will learn next:** Authenticated multi-tenant workflows with Claude and ChatGPT.

## Client Verification

- **Claude:** Connected successfully using OAuth; all 12 tools discovered; list_my_companies and get_company_settings passed.
- **ChatGPT:** Connected successfully; all 12 tools discovered; list_my_companies and get_company_settings passed.
- **Safety:** Only read-only tools were called during verification; no records were modified.
- **Evidence:** claude.png and chatgpt.png are saved in this directory.
