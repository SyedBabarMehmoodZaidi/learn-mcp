import { Client } from "pg";

export type PostgresEnv = Pick<Env, "DATABASE_URL">;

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
 * Creates a request-scoped pg.Client with a mandatory error listener so dropped
 * Neon connections never surface as unhandled runtime errors inside a Worker.
 */
export function createPgClient(
  connectionString: string,
  shouldLogError: (safeMessage: string) => boolean = () => true,
): Client {
  const normalized = connectionString.trim();
  if (!normalized) {
    throw new Error("DATABASE_URL is not configured.");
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
 */
export async function withPgClient<T>(
  env: PostgresEnv,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  let closingIntentionally = false;
  const client = createPgClient(
    env.DATABASE_URL,
    (safeMsg) => !(closingIntentionally && safeMsg.includes("This socket has been closed")),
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
