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

function resolveTestDatabaseUrl(): string {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const devVarsPath = path.join(import.meta.dirname, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    const match = content.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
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
  const databaseUrl = resolveTestDatabaseUrl();

  return {
    plugins: [
      cloudflareTest({
        config: true,
        // Keep Vitest isolated in local Miniflare D1 storage.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            SALES_MIGRATIONS: salesMigrations,
            BETTER_AUTH_SECRET:
              "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_URL: "https://example.com",
            DATABASE_URL: databaseUrl,
          },
        },
      }),
    ],
    test: {
      testTimeout: 30000,
      hookTimeout: 30000,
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
