import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { sanitizePostgresErrorMessage } from "../src/postgres-errors.ts";
import {
  embedTexts,
  formatVectorLiteral,
  splitDocumentIntoPassages,
  type EmbedEnv,
} from "../src/embeddings.ts";
import {
  COMPANY_POLICIES,
  SAMPLE_CATEGORIES,
  SAMPLE_PRODUCT_DESCRIPTIONS,
  type CompanyPolicySeed,
} from "../src/policies.ts";

function readDevVars(baseDir: string): Record<string, string> {
  const devVarsPath = path.join(baseDir, ".dev.vars");
  const result: Record<string, string> = {};
  if (!fs.existsSync(devVarsPath)) {
    return result;
  }
  const content = fs.readFileSync(devVarsPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function getArg(name: string): string {
  const flag = `--${name}`;
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1]?.trim() ?? "";
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1).trim() : "";
}

export async function embedCompanyPoliciesAndProducts(
  client: pg.Client,
  orgId: string,
  seed: CompanyPolicySeed,
  embedEnv: EmbedEnv,
): Promise<{ documentsStored: number; passagesStored: number; productsEmbedded: number }> {
  let documentsStored = 0;
  let passagesStored = 0;

  await client.query("BEGIN");
  try {
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    for (const doc of seed.documents) {
      const passages = splitDocumentIntoPassages(doc.content);
      const vectors = await embedTexts(
        passages.map((p) => p.content),
        embedEnv,
      );

      await client.query(
        `INSERT INTO policy_documents (org_id, document_id, title, source_filename, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           source_filename = EXCLUDED.source_filename,
           updated_at = NOW()`,
        [orgId, doc.documentId, doc.title, doc.sourceFilename],
      );

      await client.query(
        `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, doc.documentId],
      );

      for (let i = 0; i < passages.length; i += 1) {
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, doc.documentId, passages[i].line, passages[i].content, formatVectorLiteral(vectors[i])],
        );
        passagesStored += 1;
      }
      documentsStored += 1;
    }

    // Seed required categories for this tenant without overwriting existing rows.
    for (const category of SAMPLE_CATEGORIES) {
      await client.query(
        `INSERT INTO categories (org_id, category_id, name, tax_rate)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [orgId, category.categoryId, category.name, category.taxRate],
      );
    }

    const existingCategoriesRes = await client.query<{
      category_id: string;
      name: string;
    }>(
      `SELECT category_id, name FROM categories WHERE org_id = $1`,
      [orgId],
    );
    const categoryIdByName = new Map(
      existingCategoriesRes.rows.map((row) => [row.name, row.category_id]),
    );

    // Seed catalog products for this tenant if missing, preserving existing product data.
    for (const item of SAMPLE_PRODUCT_DESCRIPTIONS) {
      const resolvedCategoryId =
        categoryIdByName.get(item.categoryName) ?? item.categoryId;
      await client.query(
        `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [
          orgId,
          item.productId,
          resolvedCategoryId,
          item.sku,
          item.name,
          item.catalogPrice,
          item.description,
        ],
      );
    }

    // Update product descriptions and embeddings for the seeded SKUs owned by this org.
    const productDescriptions = SAMPLE_PRODUCT_DESCRIPTIONS.map((p) => p.description);
    const productVectors = await embedTexts(productDescriptions, embedEnv);
    let productsEmbedded = 0;

    for (let i = 0; i < SAMPLE_PRODUCT_DESCRIPTIONS.length; i += 1) {
      const item = SAMPLE_PRODUCT_DESCRIPTIONS[i];
      const res = await client.query(
        `UPDATE products
         SET description = $3,
             description_embedding = $4::vector
         WHERE org_id = $1 AND sku = $2`,
        [orgId, item.sku, item.description, formatVectorLiteral(productVectors[i])],
      );
      productsEmbedded += res.rowCount ?? 0;
    }

    await client.query("COMMIT");
    return { documentsStored, passagesStored, productsEmbedded };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function runCli(): Promise<void> {
  const baseDir = path.resolve(import.meta.dirname, "..");
  const devVars = readDevVars(baseDir);

  const connectionString =
    process.env.DATABASE_URL?.trim() || devVars.DATABASE_URL?.trim() || "";
  if (!connectionString || connectionString.includes("PASSWORD@")) {
    throw new Error("Set DATABASE_URL in .dev.vars or environment before running npm run embed.");
  }

  const orgA = getArg("org-a");
  const orgB = getArg("org-b");
  if (!orgA || !orgB) {
    throw new Error(
      "Usage: npm run embed -- --org-a <COMPANY_A_ORG_ID> --org-b <COMPANY_B_ORG_ID>",
    );
  }

  const embedEnv: EmbedEnv = {
    EMBEDDER_MODE: process.env.EMBEDDER_MODE || devVars.EMBEDDER_MODE,
    WORKERS_AI_ACCOUNT_ID:
      process.env.WORKERS_AI_ACCOUNT_ID || devVars.WORKERS_AI_ACCOUNT_ID,
    WORKERS_AI_API_TOKEN:
      process.env.WORKERS_AI_API_TOKEN || devVars.WORKERS_AI_API_TOKEN,
  };

  const targets: Array<{ orgId: string; seed: CompanyPolicySeed }> = [
    { orgId: orgA, seed: COMPANY_POLICIES[0] },
    { orgId: orgB, seed: COMPANY_POLICIES[1] },
  ];

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10000 });
  client.on("error", (err) => {
    console.error("[embed pg.Client error]", sanitizePostgresErrorMessage(err));
  });

  await client.connect();
  try {
    for (const target of targets) {
      const summary = await embedCompanyPoliciesAndProducts(
        client,
        target.orgId,
        target.seed,
        embedEnv,
      );
      console.log(
        `[${target.seed.companyKey}] org=${target.orgId} documents=${summary.documentsStored} passages=${summary.passagesStored} products=${summary.productsEmbedded}`,
      );
    }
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
