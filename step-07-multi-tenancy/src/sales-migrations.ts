import type { Client } from "pg";
import { sanitizePostgresErrorMessage } from "./postgres-errors.ts";

export type MigrationFile = {
  name: string;
  sql: string;
};

export type MigrationResult = {
  applied: string[];
  skipped: string[];
};

const MIGRATION_LOCK_KEY = 505001;

/**
 * Applies numbered SQL migrations in lexical order using a schema_migrations tracking
 * table and a PostgreSQL advisory lock. Shared between the CLI runner and integration tests.
 */
export async function runSqlMigrations(
  client: Client,
  files: MigrationFile[],
  options: {
    trackingSchema?: string;
    transformSql?: (sql: string) => string;
    searchPath?: string[];
  } = {},
): Promise<MigrationResult> {
  const orderedFiles = [...files].sort((a, b) => a.name.localeCompare(b.name));
  const trackingTable = options.trackingSchema
    ? `"${options.trackingSchema}".schema_migrations`
    : "schema_migrations";

  await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
  try {
    if (options.searchPath && options.searchPath.length > 0) {
      const quoted = options.searchPath.map((s) => `"${s}"`).join(", ");
      await client.query(`SET search_path TO ${quoted}`);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS ${trackingTable} (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const existing = await client.query<{ id: string }>(
      `SELECT id FROM ${trackingTable} ORDER BY id ASC`,
    );
    const alreadyApplied = new Set(existing.rows.map((row) => row.id));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const file of orderedFiles) {
      if (alreadyApplied.has(file.name)) {
        skipped.push(file.name);
        continue;
      }

      const sql = options.transformSql
        ? options.transformSql(file.sql)
        : file.sql;

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`INSERT INTO ${trackingTable} (id) VALUES ($1)`, [
          file.name,
        ]);
        await client.query("COMMIT");
        applied.push(file.name);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(
          `Migration ${file.name} failed: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    }

    return { applied, skipped };
  } finally {
    if (options.searchPath && options.searchPath.length > 0) {
      await client.query("SET search_path TO public").catch(() => {});
    }
    await client
      .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])
      .catch(() => {});
  }
}

