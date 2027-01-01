-- D1 tenant registry for Step 07 multi-tenant routing.
-- Maps each Better Auth organization ID to its isolation tier and an explicitly
-- allowlisted static Hyperdrive binding name (never arbitrary env keys).

create table if not exists "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding" text not null default 'HYPERDRIVE' check ("db_binding" in ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "created_at" date not null,
  "updated_at" date not null
);

create index if not exists "tenants_tier_idx" on "tenants" ("tier");
