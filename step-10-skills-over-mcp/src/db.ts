import { Client } from "pg";
import {
  isAllowedDbBinding,
  type TenantContext,
  type TenantDbBindingName,
} from "./tenant";

export type PostgresEnv = Partial<
  Pick<Env, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE">
> & {
  DATABASE_URL?: string;
};

/**
 * Redacts connection URIs or embedded credentials before logging Postgres errors.
 */
export function sanitizePostgresErrorMessage(err: unknown): string {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown PostgreSQL error";
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[REDACTED_DATABASE_URL]");
}

/**
 * Explicit static binding router. Never dynamically indexes `env[name]` with
 * arbitrary strings; only allowlisted bindings declared in cloudflare.config.ts
 * can be returned.
 */
export function resolveHyperdriveBinding(
  env: PostgresEnv,
  bindingName: string,
): Hyperdrive | undefined {
  if (!isAllowedDbBinding(bindingName)) {
    throw new Error(`Disallowed database binding requested: "${bindingName}".`);
  }

  switch (bindingName as TenantDbBindingName) {
    case "HYPERDRIVE":
      return env.HYPERDRIVE;
    case "HYPERDRIVE_ENTERPRISE":
      return env.HYPERDRIVE_ENTERPRISE;
  }
}

/**
 * Resolves the Postgres connection string for a tenant route (explicit Hyperdrive
 * binding first, falling back to DATABASE_URL only for local CLI scripts/tests).
 */
export function resolveConnectionString(
  env: PostgresEnv,
  bindingName: TenantDbBindingName = "HYPERDRIVE",
): string {
  const binding = resolveHyperdriveBinding(env, bindingName);
  const hyperdriveUrl = binding?.connectionString?.trim();
  if (hyperdriveUrl) {
    return hyperdriveUrl;
  }

  // Only allow the local DATABASE_URL fallback for the default shared binding;
  // never silently fall back to the shared DB when HYPERDRIVE_ENTERPRISE is missing.
  if (bindingName === "HYPERDRIVE") {
    const directUrl = env.DATABASE_URL?.trim();
    if (directUrl) {
      return directUrl;
    }
  }

  throw new Error(
    `Database connection is not configured for binding "${bindingName}".`,
  );
}

/**
 * Creates a request-scoped pg.Client with a mandatory error listener so dropped
 * connections never surface as unhandled runtime errors inside a Worker.
 */
export function createPgClient(
  connectionString: string,
  shouldLogError: (safeMessage: string) => boolean = () => true,
): Client {
  const normalized = connectionString.trim();
  if (!normalized) {
    throw new Error("Database connection string cannot be empty.");
  }

  const client = new Client({
    connectionString: normalized,
    connectionTimeoutMillis: 10000,
  });
  client.on("error", (err) => {
    const safeMsg = sanitizePostgresErrorMessage(err);
    if (shouldLogError(safeMsg)) {
      console.error("[pg.Client error]", safeMsg);
    }
  });
  return client;
}

/**
 * Executes a callback with a fresh request-scoped pg.Client and always closes it.
 * Used for CLI migration/seed scripts and explicit test setup/teardown.
 */
export async function withPgClient<T>(
  env: PostgresEnv,
  fn: (client: Client) => Promise<T>,
  bindingName: TenantDbBindingName = "HYPERDRIVE",
): Promise<T> {
  const connectionString = resolveConnectionString(env, bindingName);
  let closingIntentionally = false;
  const client = createPgClient(
    connectionString,
    (safeMsg) =>
      !(closingIntentionally && safeMsg.includes("This socket has been closed")),
  );

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closingIntentionally = true;
    await client.end().catch((err) => {
      console.error("[pg.Client close error]", sanitizePostgresErrorMessage(err));
    });
  }
}

/**
 * Single tenant-aware database router and transaction helper.
 * Routes shared-tier and enterprise-tier companies transparently through their
 * allowlisted static Hyperdrive binding, then sets transaction-local
 * `set_config('app.tenant_id', $1, true)` so pooled connections never leak state.
 */
export async function forTenant<T>(
  env: PostgresEnv,
  context: Pick<TenantContext, "organizationId"> &
    Partial<Pick<TenantContext, "dbBinding">>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const organizationId = context.organizationId?.trim();
  if (!organizationId) {
    throw new Error("Verified organizationId is required for tenant queries.");
  }

  const bindingName = context.dbBinding ?? "HYPERDRIVE";
  if (!isAllowedDbBinding(bindingName)) {
    throw new Error(`Disallowed database binding: "${String(bindingName)}".`);
  }

  return withPgClient(
    env,
    async (client) => {
      await client.query("BEGIN");
      try {
        // `true` scopes app.tenant_id to this transaction only (cleared on COMMIT/ROLLBACK).
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          organizationId,
        ]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    },
    bindingName,
  );
}
