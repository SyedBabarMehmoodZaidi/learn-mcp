import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

const NODE_BUILTINS = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  "util/types",
];

function isPlaceholderDbUrl(url: string): boolean {
  return (
    !url ||
    url.includes("USER:PASSWORD@HOST") ||
    url.includes("OWNER_USER:PASSWORD@HOST") ||
    url.includes("stockroom_app:PASSWORD@HOST") ||
    url.includes("PASTE-")
  );
}

function readDevVarsValue(key: string): string {
  const devVarsPath = path.join(import.meta.dirname, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return "";
  }
  const content = fs.readFileSync(devVarsPath, "utf8");
  const match = content.match(new RegExp(`^${key}\\s*=\\s*"?([^"\\r\\n]+)"?`, "m"));
  return match?.[1]?.trim() ?? "";
}

function resolveOwnerDatabaseUrl(): string {
  const fromEnv = process.env.DATABASE_URL?.trim() ?? "";
  if (!isPlaceholderDbUrl(fromEnv)) {
    return fromEnv;
  }
  const fromDevVars = readDevVarsValue("DATABASE_URL");
  if (!isPlaceholderDbUrl(fromDevVars)) {
    return fromDevVars;
  }
  return "";
}

function resolveAppDatabaseUrl(): string {
  const fromEnv = process.env.HYPERDRIVE_LOCAL_URL?.trim() ?? "";
  if (!isPlaceholderDbUrl(fromEnv)) {
    return fromEnv;
  }
  const fromDevVars = readDevVarsValue("HYPERDRIVE_LOCAL_URL");
  if (!isPlaceholderDbUrl(fromDevVars)) {
    return fromDevVars;
  }
  return "";
}

function readSalesMigrations(): Array<{ name: string; sql: string }> {
  const dir = path.join(import.meta.dirname, "db", "migrations");
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((file) => /^\d+_.*\.sql$/i.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(dir, name), "utf8"),
    }));
}

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);
  const salesMigrations = readSalesMigrations();
  const databaseUrl = resolveOwnerDatabaseUrl();
  const appDatabaseUrl = resolveAppDatabaseUrl();
  if (appDatabaseUrl) {
    process.env.HYPERDRIVE_LOCAL_URL = appDatabaseUrl;
  } else if (databaseUrl && !process.env.HYPERDRIVE_LOCAL_URL) {
    // Allow local Vitest worker to reach real Neon until HYPERDRIVE_LOCAL_URL is set.
    // RLS enforcement test still strictly requires APP_DATABASE_URL (stockroom_app).
    process.env.HYPERDRIVE_LOCAL_URL = databaseUrl;
  }
  const salesSource = fs.readFileSync(
    path.join(import.meta.dirname, "src", "sales.ts"),
    "utf8",
  );
  const companySource = fs.readFileSync(
    path.join(import.meta.dirname, "src", "company.ts"),
    "utf8",
  );

  return {
    plugins: [
      cloudflareTest({
        config: true,
        // Keep Vitest isolated in local Miniflare D1/KV storage.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            SALES_MIGRATIONS: salesMigrations,
            SALES_SOURCE: salesSource,
            COMPANY_SOURCE: companySource,
            BETTER_AUTH_SECRET:
              "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_URL: "https://example.com",
            EMBEDDER_MODE: "deterministic",
            DATABASE_URL: databaseUrl,
            APP_DATABASE_URL: appDatabaseUrl,
          },
        },
      }),
    ],
    test: {
      testTimeout: 90000,
      hookTimeout: 60000,
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["pg"],
            rolldownOptions: {
              external: NODE_BUILTINS,
            },
          },
        },
      },
    },
  };
});
