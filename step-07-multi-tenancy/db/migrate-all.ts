import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { sanitizePostgresErrorMessage } from "../src/postgres-errors.ts";
import { applySalesMigrations } from "./migrate.ts";

type MigrationTarget = {
  label: string;
  envKey: "DATABASE_URL" | "ENTERPRISE_DATABASE_URL";
};

const TARGETS: MigrationTarget[] = [
  { label: "shared", envKey: "DATABASE_URL" },
  { label: "enterprise", envKey: "ENTERPRISE_DATABASE_URL" },
];

function isPlaceholder(url: string): boolean {
  return (
    !url ||
    url.includes("USER:PASSWORD@HOST") ||
    url.includes("OWNER_USER:PASSWORD@HOST") ||
    url.includes("SHARED_HOST") ||
    url.includes("ENTERPRISE_HOST") ||
    url.includes("PASTE-")
  );
}

function readUrl(envKey: string, baseDir: string): string {
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv && !isPlaceholder(fromEnv)) {
    return fromEnv;
  }

  const devVarsPath = path.join(baseDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    const match = content.match(new RegExp(`^${envKey}\\s*=\\s*"?([^"\\r\\n]+)"?`, "m"));
    const val = match?.[1]?.trim() ?? "";
    if (val && !isPlaceholder(val)) {
      return val;
    }
  }

  return "";
}

async function runCli(): Promise<void> {
  const baseDir = path.resolve(import.meta.dirname, "..");
  let migratedCount = 0;

  for (const target of TARGETS) {
    const connectionString = readUrl(target.envKey, baseDir);
    if (!connectionString) {
      console.log(`[${target.label}] Skipped (${target.envKey} not configured or still placeholder).`);
      continue;
    }

    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10000 });
    client.on("error", (err) => {
      console.error(`[${target.label} pg.Client error]`, sanitizePostgresErrorMessage(err));
    });

    try {
      await client.connect();
      const result = await applySalesMigrations(client);
      migratedCount += 1;
      console.log(
        `[${target.label}] Applied: ${result.applied.length} (${result.applied.join(", ") || "none"}), Skipped: ${result.skipped.length}`,
      );
    } finally {
      await client.end().catch(() => {});
    }
  }

  if (migratedCount === 0) {
    throw new Error("No tenant databases configured. Set DATABASE_URL (and optionally ENTERPRISE_DATABASE_URL).");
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

