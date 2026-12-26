import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { sanitizePostgresErrorMessage } from "../src/postgres-errors.ts";
import { loadDatabaseUrlFromEnvOrDevVars } from "./migrate.ts";
import { seedCompanySalesData } from "../src/sales-seed.ts";

type CliOptions = {
  orgId?: string;
  email?: string;
  localD1: boolean;
};

type D1QueryEnvelope<T> = Array<{
  results?: T[];
  success?: boolean;
}>;

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { localD1: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--org" && argv[i + 1]) {
      options.orgId = argv[i + 1].trim();
      i += 1;
    } else if (arg === "--email" && argv[i + 1]) {
      options.email = argv[i + 1].trim();
      i += 1;
    } else if (arg === "--local") {
      options.localD1 = true;
    }
  }
  return options;
}

function readAuthDbId(rootDir: string): string {
  const configPath = path.join(rootDir, "cloudflare.config.ts");
  const configRaw = fs.readFileSync(configPath, "utf8");
  const match = configRaw.match(/AUTH_DB:\s*bindings\.d1\(\{\s*id:\s*"([^"]+)"/);
  if (!match?.[1] || /^0+$/.test(match[1].replace(/-/g, ""))) {
    throw new Error(
      "AUTH_DB D1 database ID is not configured yet in cloudflare.config.ts (create learn-mcp-step-06-auth in Phase 4/5 first).",
    );
  }
  return match[1];
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function queryBetterAuthD1<T>(
  rootDir: string,
  authDbId: string,
  sql: string,
  localD1: boolean,
): T[] {
  const cfBin = path.join(rootDir, "node_modules", "cf", "bin", "cf");
  const singleLineSql = sql.replace(/\s+/g, " ").trim();
  const args = [cfBin, "d1", "query", authDbId, "--sql", singleLineSql];
  if (localD1) {
    args.push("--local");
  }

  const stdout = execFileSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
  });

  const jsonStart = stdout.indexOf("[");
  if (jsonStart === -1) {
    throw new Error("Unexpected cf d1 query output while verifying organization.");
  }

  const parsed = JSON.parse(stdout.slice(jsonStart)) as D1QueryEnvelope<T>;
  return parsed[0]?.results ?? [];
}

function resolveVerifiedOrgId(
  rootDir: string,
  options: CliOptions,
): { id: string; name: string } {
  if (!options.orgId && !options.email) {
    throw new Error(
      "Usage: npm run db:seed -- --org <better-auth-org-id> OR --email <user-email> [--local]",
    );
  }

  const authDbId = readAuthDbId(rootDir);

  if (options.orgId) {
    const rows = queryBetterAuthD1<{ id: string; name: string }>(
      rootDir,
      authDbId,
      `SELECT id, name FROM organization WHERE id = ${quoteSqlString(options.orgId)} LIMIT 1`,
      options.localD1,
    );
    if (rows.length === 0) {
      throw new Error(
        `Organization "${options.orgId}" was not found in Better Auth D1 (${options.localD1 ? "local" : "remote"}). Sign up first or verify --org / --local.`,
      );
    }
    return rows[0];
  }

  const memberships = queryBetterAuthD1<{
    organizationId: string;
    name: string;
    role: string;
  }>(
    rootDir,
    authDbId,
    `SELECT m.organizationId, o.name, m.role
     FROM member m
     INNER JOIN user u ON u.id = m.userId
     INNER JOIN organization o ON o.id = m.organizationId
     WHERE lower(u.email) = lower(${quoteSqlString(options.email!)})
     ORDER BY m.createdAt ASC`,
    options.localD1,
  );

  if (memberships.length === 0) {
    throw new Error(
      `No Better Auth organization membership found for user "${options.email}". Sign up first.`,
    );
  }

  if (memberships.length > 1) {
    const list = memberships
      .map((m) => `${m.organizationId} (${m.name}, role=${m.role})`)
      .join("; ");
    throw new Error(
      `User "${options.email}" belongs to multiple organizations. Re-run with --org <id>. Available: ${list}`,
    );
  }

  return { id: memberships[0].organizationId, name: memberships[0].name };
}

async function runCli(): Promise<void> {
  const rootDir = path.resolve(import.meta.dirname, "..");
  const options = parseArgs(process.argv.slice(2));
  const verifiedOrg = resolveVerifiedOrgId(rootDir, options);

  const connectionString = loadDatabaseUrlFromEnvOrDevVars(rootDir);
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => {
    console.error("[pg.Client error]", sanitizePostgresErrorMessage(err));
  });

  try {
    await client.connect();
    const summary = await seedCompanySalesData(client, verifiedOrg.id);
    console.log(
      `Seeded verified organization "${verifiedOrg.name}" (${verifiedOrg.id}):`,
      JSON.stringify(summary),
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
