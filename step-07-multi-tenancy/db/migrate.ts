import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import type { Client } from "pg";
import { sanitizePostgresErrorMessage } from "../src/postgres-errors.ts";
import {
  runSqlMigrations,
  type MigrationFile,
  type MigrationResult,
} from "../src/sales-migrations.ts";

export function loadDatabaseUrlFromEnvOrDevVars(
  baseDir = path.resolve(import.meta.dirname, ".."),
): string {
  const fromEnv = process.env.DATABASE_URL?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const devVarsPath = path.join(baseDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    const match = content.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  throw new Error(
    "DATABASE_URL is not configured in environment variables or .dev.vars.",
  );
}

export function listMigrationFiles(
  migrationsDir = path.join(import.meta.dirname, "migrations"),
): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  return fs
    .readdirSync(migrationsDir)
    .filter((file) => /^\d+_.*\.sql$/i.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(migrationsDir, name), "utf8"),
    }));
}

export async function applySalesMigrations(
  client: Client,
  options: { migrationsDir?: string } = {},
): Promise<MigrationResult> {
  const files = listMigrationFiles(options.migrationsDir);
  return runSqlMigrations(client, files);
}

async function runCli(): Promise<void> {
  const connectionString = loadDatabaseUrlFromEnvOrDevVars();
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => {
    console.error("[pg.Client error]", sanitizePostgresErrorMessage(err));
  });

  try {
    await client.connect();
    const result = await applySalesMigrations(client);
    console.log(
      `Migrations complete. Applied: ${result.applied.length} (${result.applied.join(", ") || "none"}), Skipped: ${result.skipped.length} (${result.skipped.join(", ") || "none"})`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().catch((err) => {
    console.error(sanitizePostgresErrorMessage(err));
    process.exitCode = 1;
  });
}

