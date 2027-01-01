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

type FlatSaleRow = {
  order_id: string;
  order_date: string;
  order_status: string;
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  product_id: string;
  product_name: string;
  category_name: string;
  category_tax_rate: string;
  catalog_unit_price: string;
  sale_unit_price: string;
  quantity: number;
};

type CategoryRow = {
  category_id: string;
  name: string;
  tax_rate: string;
};

type CustomerRow = {
  customer_id: string;
  name: string;
  email: string;
  city: string;
};

type ProductRow = {
  product_id: string;
  category_id: string;
  sku: string;
  name: string;
  catalog_price: string;
  active: boolean;
};

type OrderRow = {
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
};

type OrderItemRow = {
  order_id: string;
  line_number: number;
  product_id: string;
  quantity: number;
  unit_price: string;
};

/**
 * Copies the template company's staging and normalized 3NF sales dataset into a
 * verified tenant organization ID inside one atomic transaction.
 * Works under FORCE ROW LEVEL SECURITY by setting `app.tenant_id` for the source
 * read phase and switching to the target organization for batched inserts.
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
    // 1. Read template rows under source tenant context (FORCE RLS applies to owner too).
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      sourceOrgId,
    ]);

    const flatRows = (
      await client.query<FlatSaleRow>(
        `SELECT order_id, order_date::text AS order_date, order_status, customer_id,
                customer_name, customer_email, customer_city, product_id, product_name,
                category_name, category_tax_rate::text, catalog_unit_price::text,
                sale_unit_price::text, quantity
         FROM staging.flat_sales
         WHERE org_id = $1
         ORDER BY row_id ASC`,
        [sourceOrgId],
      )
    ).rows;

    const categories = (
      await client.query<CategoryRow>(
        `SELECT category_id, name, tax_rate::text FROM categories WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const customers = (
      await client.query<CustomerRow>(
        `SELECT customer_id, name, email, city FROM customers WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const products = (
      await client.query<ProductRow>(
        `SELECT product_id, category_id, sku, name, catalog_price::text, active FROM products WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const orders = (
      await client.query<OrderRow>(
        `SELECT order_id, customer_id, order_date::text AS order_date, status FROM orders WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const orderItems = (
      await client.query<OrderItemRow>(
        `SELECT order_id, line_number, product_id, quantity, unit_price::text FROM order_items WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    // 2. Switch transaction tenant context to target organization before batched inserts.
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      normalizedTarget,
    ]);

    const existingFlat = await client.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM staging.flat_sales WHERE org_id = $1`,
      [normalizedTarget],
    );

    let flatRowsInserted = 0;
    if (Number(existingFlat.rows[0]?.total ?? "0") === 0 && flatRows.length > 0) {
      const flatRes = await client.query(
        `INSERT INTO staging.flat_sales (
           org_id, order_id, order_date, order_status, customer_id,
           customer_name, customer_email, customer_city, product_id,
           product_name, category_name, category_tax_rate,
           catalog_unit_price, sale_unit_price, quantity
         )
         SELECT
           $1, r.order_id, r.order_date, r.order_status, r.customer_id,
           r.customer_name, r.customer_email, r.customer_city, r.product_id,
           r.product_name, r.category_name, r.category_tax_rate,
           r.catalog_unit_price, r.sale_unit_price, r.quantity
         FROM jsonb_to_recordset($2::jsonb) AS r(
           order_id text,
           order_date date,
           order_status text,
           customer_id text,
           customer_name text,
           customer_email text,
           customer_city text,
           product_id text,
           product_name text,
           category_name text,
           category_tax_rate numeric,
           catalog_unit_price numeric,
           sale_unit_price numeric,
           quantity int
         )`,
        [normalizedTarget, JSON.stringify(flatRows)],
      );
      flatRowsInserted = flatRes.rowCount ?? 0;
    }

    const categoriesRes =
      categories.length > 0
        ? await client.query(
            `INSERT INTO categories (org_id, category_id, name, tax_rate)
             SELECT $1, r.category_id, r.name, r.tax_rate
             FROM jsonb_to_recordset($2::jsonb) AS r(category_id text, name text, tax_rate numeric)
             ON CONFLICT (org_id, category_id) DO NOTHING`,
            [normalizedTarget, JSON.stringify(categories)],
          )
        : { rowCount: 0 };

    const customersRes =
      customers.length > 0
        ? await client.query(
            `INSERT INTO customers (org_id, customer_id, name, email, city)
             SELECT $1, r.customer_id, r.name, r.email, r.city
             FROM jsonb_to_recordset($2::jsonb) AS r(customer_id text, name text, email text, city text)
             ON CONFLICT (org_id, customer_id) DO NOTHING`,
            [normalizedTarget, JSON.stringify(customers)],
          )
        : { rowCount: 0 };

    const productsRes =
      products.length > 0
        ? await client.query(
            `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price, active)
             SELECT $1, r.product_id, r.category_id, r.sku, r.name, r.catalog_price, r.active
             FROM jsonb_to_recordset($2::jsonb) AS r(
               product_id text,
               category_id text,
               sku text,
               name text,
               catalog_price numeric,
               active boolean
             )
             ON CONFLICT (org_id, product_id) DO NOTHING`,
            [normalizedTarget, JSON.stringify(products)],
          )
        : { rowCount: 0 };

    const ordersRes =
      orders.length > 0
        ? await client.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
             SELECT $1, r.order_id, r.customer_id, r.order_date, r.status
             FROM jsonb_to_recordset($2::jsonb) AS r(
               order_id text,
               customer_id text,
               order_date date,
               status text
             )
             ON CONFLICT (org_id, order_id) DO NOTHING`,
            [normalizedTarget, JSON.stringify(orders)],
          )
        : { rowCount: 0 };

    const orderItemsRes =
      orderItems.length > 0
        ? await client.query(
            `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
             SELECT $1, r.order_id, r.line_number, r.product_id, r.quantity, r.unit_price
             FROM jsonb_to_recordset($2::jsonb) AS r(
               order_id text,
               line_number int,
               product_id text,
               quantity int,
               unit_price numeric
             )
             ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
            [normalizedTarget, JSON.stringify(orderItems)],
          )
        : { rowCount: 0 };

    await client.query("COMMIT");

    return {
      targetOrgId: normalizedTarget,
      sourceOrgId,
      flatRowsInserted,
      categoriesInserted: categoriesRes.rowCount ?? 0,
      customersInserted: customersRes.rowCount ?? 0,
      productsInserted: productsRes.rowCount ?? 0,
      ordersInserted: ordersRes.rowCount ?? 0,
      orderItemsInserted: orderItemsRes.rowCount ?? 0,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/**
 * Deletes rows strictly for isolated test organization IDs (never touches demo-stockroom or real tenants).
 * Sets `app.tenant_id` per org so cleanup also works under FORCE ROW LEVEL SECURITY.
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
    for (const orgId of safeIds) {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [
        orgId,
      ]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
