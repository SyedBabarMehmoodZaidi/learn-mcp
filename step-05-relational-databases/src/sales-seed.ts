import type { Client } from "pg";

export const DEMO_SOURCE_ORG_ID = "demo-stockroom";

export type SeedSummary = {
  targetOrgId: string;
  sourceOrgId: string;
  flatRowsInserted: number;
  categoriesInserted: number;
  customersInserted: number;
  productsInserted: number;
  ordersInserted: number;
  orderItemsInserted: number;
};

/**
 * Copies the template company's staging and normalized 3NF sales dataset into a
 * verified tenant organization ID inside one atomic transaction.
 */
export async function seedCompanySalesData(
  client: Client,
  targetOrgId: string,
  sourceOrgId = DEMO_SOURCE_ORG_ID,
): Promise<SeedSummary> {
  const normalizedTarget = targetOrgId.trim();
  if (!normalizedTarget) {
    throw new Error("targetOrgId must be a non-empty organization ID.");
  }
  if (normalizedTarget === sourceOrgId) {
    throw new Error("Refusing to seed demo template org onto itself.");
  }

  await client.query("BEGIN");
  try {
    const existingFlat = await client.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM staging.flat_sales WHERE org_id = $1`,
      [normalizedTarget],
    );

    let flatRowsInserted = 0;
    if (Number(existingFlat.rows[0]?.total ?? "0") === 0) {
      const flatInsert = await client.query(
        `INSERT INTO staging.flat_sales (
           org_id,
           order_id,
           order_date,
           order_status,
           customer_id,
           customer_name,
           customer_email,
           customer_city,
           product_id,
           product_name,
           category_name,
           category_tax_rate,
           catalog_unit_price,
           sale_unit_price,
           quantity
         )
         SELECT
           $1,
           order_id,
           order_date,
           order_status,
           customer_id,
           customer_name,
           customer_email,
           customer_city,
           product_id,
           product_name,
           category_name,
           category_tax_rate,
           catalog_unit_price,
           sale_unit_price,
           quantity
         FROM staging.flat_sales
         WHERE org_id = $2
         ORDER BY row_id ASC`,
        [normalizedTarget, sourceOrgId],
      );
      flatRowsInserted = flatInsert.rowCount ?? 0;
    }

    const categoriesInsert = await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate
       FROM categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [normalizedTarget, sourceOrgId],
    );

    const customersInsert = await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [normalizedTarget, sourceOrgId],
    );

    const productsInsert = await client.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price, active)
       SELECT $1, product_id, category_id, sku, name, catalog_price, active
       FROM products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [normalizedTarget, sourceOrgId],
    );

    const ordersInsert = await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [normalizedTarget, sourceOrgId],
    );

    const orderItemsInsert = await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price
       FROM order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [normalizedTarget, sourceOrgId],
    );

    await client.query("COMMIT");

    return {
      targetOrgId: normalizedTarget,
      sourceOrgId,
      flatRowsInserted,
      categoriesInserted: categoriesInsert.rowCount ?? 0,
      customersInserted: customersInsert.rowCount ?? 0,
      productsInserted: productsInsert.rowCount ?? 0,
      ordersInserted: ordersInsert.rowCount ?? 0,
      orderItemsInserted: orderItemsInsert.rowCount ?? 0,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/**
 * Deletes rows strictly for isolated test organization IDs (never touches demo-stockroom or real tenants).
 */
export async function deleteTestOrganizationSalesData(
  client: Client,
  orgIds: string[],
): Promise<void> {
  const safeIds = orgIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== DEMO_SOURCE_ORG_ID);
  if (safeIds.length === 0) {
    return;
  }

  await client.query("BEGIN");
  try {
    await client.query(`DELETE FROM order_items WHERE org_id = ANY($1::text[])`, [
      safeIds,
    ]);
    await client.query(`DELETE FROM orders WHERE org_id = ANY($1::text[])`, [
      safeIds,
    ]);
    await client.query(`DELETE FROM products WHERE org_id = ANY($1::text[])`, [
      safeIds,
    ]);
    await client.query(`DELETE FROM customers WHERE org_id = ANY($1::text[])`, [
      safeIds,
    ]);
    await client.query(`DELETE FROM categories WHERE org_id = ANY($1::text[])`, [
      safeIds,
    ]);
    await client.query(
      `DELETE FROM staging.flat_sales WHERE org_id = ANY($1::text[])`,
      [safeIds],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
