import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { Client } from "pg";
import { z } from "zod";
import {
  forTenant,
  sanitizePostgresErrorMessage,
  type PostgresEnv,
} from "./db";
import { enforceWriteRateLimit, type UserStateEnv } from "./user-state";
import type { TenantContext } from "./tenant";

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "repeat_customers",
  "historical_price_variance",
  "highest_revenue_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISON_ASPECTS = [
  "data_anomalies",
  "customer_city_conflicts",
  "top_products",
  "revenue_by_category",
  "revenue_by_city",
] as const;

export type DesignComparisonAspect = (typeof DESIGN_COMPARISON_ASPECTS)[number];

export const ORDER_STATUSES = [
  "paid",
  "pending",
  "cancelled",
  "refunded",
] as const;

const BusinessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
const ComparisonAspectSchema = z.enum(DESIGN_COMPARISON_ASPECTS);
const OrderStatusSchema = z.enum(ORDER_STATUSES);
const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.");

export class RecoverableToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverableToolError";
  }
}

type OrderCursor = {
  orderDate: string;
  orderId: string;
};

function encodeOrderCursor(cursor: OrderCursor): string {
  return btoa(JSON.stringify(cursor))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeOrderCursor(raw: string): OrderCursor {
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(padded);
    const parsed = JSON.parse(json) as Partial<OrderCursor>;
    if (
      typeof parsed.orderDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
  } catch {
    // Fall through to uniform error.
  }
  throw new RecoverableToolError("Invalid pagination cursor.");
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function successResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

async function runDescribeSchema(client: Client) {
  const columnsRes = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE (table_schema = 'public' AND table_name IN ('categories', 'customers', 'products', 'orders', 'order_items', 'company_settings', 'policy_documents', 'policy_passages', 'company_playbook'))
        OR (table_schema = 'staging' AND table_name = 'flat_sales')
     ORDER BY
       CASE table_schema WHEN 'public' THEN 1 ELSE 2 END,
       table_name,
       ordinal_position`,
  );

  const constraintsRes = await client.query<{
    table_schema: string;
    table_name: string;
    constraint_name: string;
    constraint_type: string;
    definition: string;
  }>(
    `SELECT
       n.nspname AS table_schema,
       c.relname AS table_name,
       con.conname AS constraint_name,
       CASE con.contype
         WHEN 'p' THEN 'PRIMARY KEY'
         WHEN 'f' THEN 'FOREIGN KEY'
         WHEN 'u' THEN 'UNIQUE'
         WHEN 'c' THEN 'CHECK'
         ELSE con.contype::text
       END AS constraint_type,
       pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     INNER JOIN pg_class c ON c.oid = con.conrelid
     INNER JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE (n.nspname = 'public' AND c.relname IN ('categories', 'customers', 'products', 'orders', 'order_items', 'company_settings'))
        OR (n.nspname = 'staging' AND c.relname = 'flat_sales')
     ORDER BY n.nspname, c.relname, con.contype, con.conname`,
  );

  const grouped = new Map<
    string,
    {
      schema: string;
      table: string;
      normalFormRole: string;
      columns: Array<{ name: string; dataType: string; nullable: boolean }>;
      constraints: Array<{ name: string; type: string; definition: string }>;
    }
  >();

  for (const col of columnsRes.rows) {
    const key = `${col.table_schema}.${col.table_name}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        schema: col.table_schema,
        table: col.table_name,
        normalFormRole:
          col.table_schema === "staging"
            ? "Unnormalized spreadsheet import with FORCE RLS"
            : col.table_name === "order_items"
              ? "3NF with deliberate unit_price copy at time of sale + FORCE RLS"
              : "3NF tenant-scoped table (composite org_id keys + FORCE RLS)",
        columns: [],
        constraints: [],
      };
      grouped.set(key, entry);
    }
    entry.columns.push({
      name: col.column_name,
      dataType: col.data_type,
      nullable: col.is_nullable === "YES",
    });
  }

  for (const con of constraintsRes.rows) {
    const key = `${con.table_schema}.${con.table_name}`;
    const entry = grouped.get(key);
    if (entry) {
      entry.constraints.push({
        name: con.constraint_name,
        type: con.constraint_type,
        definition: con.definition,
      });
    }
  }

  return {
    tenantKeyPattern:
      "Every 3NF primary key and foreign key begins with org_id, backed by FORCE ROW LEVEL SECURITY and transaction-local set_config('app.tenant_id', $1, true).",
    deliberateDenormalization:
      "order_items.unit_price stores the price at time of sale so updates to products.catalog_price never rewrite historical revenue.",
    tables: Array.from(grouped.values()),
  };
}

export async function runBusinessQuestion(
  client: Client,
  organizationId: string,
  question: BusinessQuestion,
  limit: number,
): Promise<{
  question: BusinessQuestion;
  organizationId: string;
  description: string;
  rows: Array<Record<string, unknown>>;
}> {
  switch (question) {
    case "monthly_revenue": {
      const res = await client.query(
        `SELECT
           TO_CHAR(o.order_date, 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM orders o
         INNER JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status = 'paid'
         GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
         ORDER BY month ASC`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description:
          "Paid order count, units sold, and revenue grouped by calendar month.",
        rows: res.rows,
      };
    }

    case "top_products": {
      const res = await client.query(
        `SELECT
           p.product_id,
           p.sku,
           p.name AS product_name,
           c.name AS category_name,
           p.catalog_price::float8 AS current_catalog_price,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM order_items oi
         INNER JOIN orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         INNER JOIN categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE o.org_id = $1 AND o.status = 'paid'
         GROUP BY p.product_id, p.sku, p.name, c.name, p.catalog_price
         ORDER BY revenue DESC, p.product_id ASC
         LIMIT $2`,
        [organizationId, limit],
      );
      return {
        question,
        organizationId,
        description:
          "Top-selling products by paid revenue using historical unit_price.",
        rows: res.rows,
      };
    }

    case "best_customers": {
      const res = await client.query(
        `SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           SUM(oi.quantity)::int AS units_bought,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
         FROM customers cu
         INNER JOIN orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1 AND o.status = 'paid'
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY total_spend DESC, cu.customer_id ASC
         LIMIT $2`,
        [organizationId, limit],
      );
      return {
        question,
        organizationId,
        description:
          "Customers ranked by total paid spend with single authoritative city.",
        rows: res.rows,
      };
    }

    case "revenue_by_category": {
      const res = await client.query(
        `SELECT
           c.category_id,
           c.name AS category_name,
           c.tax_rate::float8 AS tax_rate,
           COUNT(DISTINCT p.product_id)::int AS products_sold,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM categories c
         INNER JOIN products p
           ON p.org_id = c.org_id AND p.category_id = c.category_id
         INNER JOIN order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         INNER JOIN orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE c.org_id = $1 AND o.status = 'paid'
         GROUP BY c.category_id, c.name, c.tax_rate
         ORDER BY revenue DESC, c.category_id ASC`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description:
          "Paid sales revenue and normalized tax rate grouped by category.",
        rows: res.rows,
      };
    }

    case "revenue_by_city": {
      const res = await client.query(
        `SELECT
           cu.city,
           COUNT(DISTINCT cu.customer_id)::int AS customers,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM customers cu
         INNER JOIN orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1 AND o.status = 'paid'
         GROUP BY cu.city
         ORDER BY revenue DESC, cu.city ASC`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description:
          "Paid revenue grouped by each customer's authoritative city in 3NF.",
        rows: res.rows,
      };
    }

    case "order_status_breakdown": {
      const res = await client.query(
        `SELECT
           o.status,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           COALESCE(SUM(oi.quantity), 0)::int AS total_units,
           ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS gross_amount
         FROM orders o
         LEFT JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY order_count DESC, o.status ASC`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description:
          "Order count, units, and gross line value broken down by order status.",
        rows: res.rows,
      };
    }

    case "average_order_value": {
      const res = await client.query(
        `WITH order_totals AS (
           SELECT
             o.order_id,
             SUM(oi.quantity * oi.unit_price) AS order_total
           FROM orders o
           INNER JOIN order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.status = 'paid'
           GROUP BY o.order_id
         )
         SELECT
           COUNT(*)::int AS paid_order_count,
           ROUND(COALESCE(SUM(order_total), 0), 2)::float8 AS total_paid_revenue,
           ROUND(COALESCE(AVG(order_total), 0), 2)::float8 AS average_order_value,
           ROUND(COALESCE(MIN(order_total), 0), 2)::float8 AS min_order_value,
           ROUND(COALESCE(MAX(order_total), 0), 2)::float8 AS max_order_value
         FROM order_totals`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description:
          "Summary statistics (count, total, average, min, max) across paid orders.",
        rows: res.rows,
      };
    }

    case "repeat_customers": {
      const res = await client.query(
        `SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           MIN(o.order_date)::text AS first_order_date,
           MAX(o.order_date)::text AS latest_order_date,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
         FROM customers cu
         INNER JOIN orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1 AND o.status = 'paid'
         GROUP BY cu.customer_id, cu.name, cu.city
         HAVING COUNT(DISTINCT o.order_id) >= 2
         ORDER BY paid_orders DESC, total_spend DESC, cu.customer_id ASC`,
        [organizationId],
      );
      return {
        question,
        organizationId,
        description: "Repeat customers with two or more paid orders.",
        rows: res.rows,
      };
    }

    case "historical_price_variance": {
      const res = await client.query(
        `SELECT
           oi.order_id,
           o.order_date::text AS order_date,
           p.product_id,
           p.name AS product_name,
           oi.quantity,
           oi.unit_price::float8 AS sold_unit_price,
           p.catalog_price::float8 AS current_catalog_price,
           ROUND((p.catalog_price - oi.unit_price) * oi.quantity, 2)::float8 AS revenue_drift_if_recomputed
         FROM order_items oi
         INNER JOIN orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.unit_price <> p.catalog_price
         ORDER BY o.order_date ASC, oi.order_id ASC, oi.line_number ASC
         LIMIT $2`,
        [organizationId, limit],
      );
      return {
        question,
        organizationId,
        description:
          "Order lines whose captured sale unit_price differs from current products.catalog_price.",
        rows: res.rows,
      };
    }

    case "highest_revenue_orders": {
      const res = await client.query(
        `SELECT
           o.order_id,
           o.order_date::text AS order_date,
           cu.name AS customer_name,
           cu.city,
           COUNT(oi.line_number)::int AS line_count,
           SUM(oi.quantity)::int AS total_units,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
         FROM orders o
         INNER JOIN customers cu
           ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         INNER JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status = 'paid'
         GROUP BY o.order_id, o.order_date, cu.name, cu.city
         ORDER BY order_total DESC, o.order_id ASC
         LIMIT $2`,
        [organizationId, limit],
      );
      return {
        question,
        organizationId,
        description:
          "Highest-value paid orders with customer details and line counts.",
        rows: res.rows,
      };
    }
  }
}

async function runCompareDesigns(
  client: Client,
  organizationId: string,
  aspect: DesignComparisonAspect,
) {
  switch (aspect) {
    case "customer_city_conflicts": {
      const flatConflicts = await client.query(
        `SELECT
           customer_id,
           customer_name,
           ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS flat_cities,
           COUNT(DISTINCT customer_city)::int AS distinct_city_count
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_id, customer_name
         HAVING COUNT(DISTINCT customer_city) > 1
         ORDER BY customer_id`,
        [organizationId],
      );

      const normalizedCustomers = await client.query(
        `SELECT customer_id, name, city
         FROM customers
         WHERE org_id = $1
         ORDER BY customer_id`,
        [organizationId],
      );

      return {
        aspect,
        organizationId,
        summary:
          "In staging.flat_sales, updating a customer's city on new orders leaves older rows stale (update anomaly). 2NF/3NF stores each customer's city once.",
        flatDesignResults: flatConflicts.rows,
        normalizedDesignResults: normalizedCustomers.rows,
      };
    }

    case "top_products": {
      const flatProducts = await client.query(
        `SELECT
           product_id,
           product_name,
           SUM(quantity)::int AS units_reported,
           ROUND(SUM(quantity * sale_unit_price), 2)::float8 AS revenue_reported
         FROM staging.flat_sales
         WHERE org_id = $1 AND order_status = 'paid'
         GROUP BY product_id, product_name
         ORDER BY revenue_reported DESC, product_id ASC`,
        [organizationId],
      );

      const normalizedProducts = await runBusinessQuestion(
        client,
        organizationId,
        "top_products",
        25,
      );

      return {
        aspect,
        organizationId,
        summary:
          "staging.flat_sales splits USB-C Pro Dock across legacy/current names and lumps multi-product cells together (1NF violation). 3NF splits every line atomically and unifies product names.",
        flatDesignResults: flatProducts.rows,
        normalizedDesignResults: normalizedProducts.rows,
      };
    }

    case "revenue_by_category": {
      const flatCategories = await client.query(
        `SELECT
           category_name,
           ARRAY_AGG(DISTINCT category_tax_rate ORDER BY category_tax_rate) AS tax_rates_found,
           ROUND(SUM(quantity * sale_unit_price), 2)::float8 AS revenue_reported
         FROM staging.flat_sales
         WHERE org_id = $1 AND order_status = 'paid'
         GROUP BY category_name
         ORDER BY revenue_reported DESC, category_name ASC`,
        [organizationId],
      );

      const normalizedCategories = await runBusinessQuestion(
        client,
        organizationId,
        "revenue_by_category",
        25,
      );

      return {
        aspect,
        organizationId,
        summary:
          "staging.flat_sales leaks a composite 'Hardware, Accessories' category and conflicting Accessories tax rates (3NF transitive anomaly). Normalized categories assigns each product one category and tax rate.",
        flatDesignResults: flatCategories.rows,
        normalizedDesignResults: normalizedCategories.rows,
      };
    }

    case "revenue_by_city": {
      const flatCities = await client.query(
        `SELECT
           customer_city AS city,
           COUNT(DISTINCT order_id)::int AS paid_orders,
           ROUND(SUM(quantity * sale_unit_price), 2)::float8 AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1 AND order_status = 'paid'
         GROUP BY customer_city
         ORDER BY revenue DESC, city ASC`,
        [organizationId],
      );

      const normalizedCities = await runBusinessQuestion(
        client,
        organizationId,
        "revenue_by_city",
        25,
      );

      return {
        aspect,
        organizationId,
        summary:
          "staging.flat_sales splits a moved customer's revenue between Lahore and Karachi. 3NF attributes all orders consistently to the customer's single authoritative city.",
        flatDesignResults: flatCities.rows,
        normalizedDesignResults: normalizedCities.rows,
      };
    }

    case "data_anomalies": {
      const firstNfViolations = await client.query(
        `SELECT order_id, order_date::text AS order_date, product_id, product_name, category_name, sale_unit_price::float8, quantity
         FROM staging.flat_sales
         WHERE org_id = $1 AND (product_id LIKE '%,%' OR product_name LIKE '%,%' OR category_name LIKE '%,%')
         ORDER BY order_id`,
        [organizationId],
      );

      const cityConflicts = await client.query(
        `SELECT customer_id, customer_name, ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS conflicting_cities
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_id, customer_name
         HAVING COUNT(DISTINCT customer_city) > 1`,
        [organizationId],
      );

      const taxConflicts = await client.query(
        `SELECT category_name, ARRAY_AGG(DISTINCT category_tax_rate::float8 ORDER BY category_tax_rate::float8) AS conflicting_tax_rates
         FROM staging.flat_sales
         WHERE org_id = $1 AND category_name NOT LIKE '%,%'
         GROUP BY category_name
         HAVING COUNT(DISTINCT category_tax_rate) > 1`,
        [organizationId],
      );

      const productNameSplits = await client.query(
        `SELECT product_id, ARRAY_AGG(DISTINCT product_name ORDER BY product_name) AS conflicting_names
         FROM staging.flat_sales
         WHERE org_id = $1 AND product_id NOT LIKE '%,%'
         GROUP BY product_id
         HAVING COUNT(DISTINCT product_name) > 1`,
        [organizationId],
      );

      const normalizedCounts = await client.query<{
        customers: number;
        categories: number;
        products: number;
        orders: number;
        order_items: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM customers WHERE org_id = $1) AS customers,
           (SELECT COUNT(*)::int FROM categories WHERE org_id = $1) AS categories,
           (SELECT COUNT(*)::int FROM products WHERE org_id = $1) AS products,
           (SELECT COUNT(*)::int FROM orders WHERE org_id = $1) AS orders,
           (SELECT COUNT(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
        [organizationId],
      );

      return {
        aspect,
        organizationId,
        summary:
          "Audit comparing staging.flat_sales against normalized 3NF tables across 1NF, 2NF, and 3NF anomalies.",
        flatDesignResults: {
          firstNfMultiValueRows: firstNfViolations.rows,
          secondNfCityUpdateAnomalies: cityConflicts.rows,
          thirdNfCategoryTaxAnomalies: taxConflicts.rows,
          productNameDriftAnomalies: productNameSplits.rows,
        },
        normalizedDesignResults: {
          rowCountsByTable: normalizedCounts.rows[0] ?? null,
          anomaliesRemaining: 0,
        },
      };
    }
  }
}

export async function runListOrders(
  client: Client,
  organizationId: string,
  filters: {
    fromDate?: string;
    toDate?: string;
    customerId?: string;
    productId?: string;
    status?: (typeof ORDER_STATUSES)[number];
    limit: number;
    cursor?: string;
  },
) {
  const params: Array<string | number> = [organizationId];
  const conditions: string[] = ["o.org_id = $1"];

  if (filters.fromDate) {
    params.push(filters.fromDate);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (filters.toDate) {
    params.push(filters.toDate);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  if (filters.customerId) {
    params.push(filters.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (filters.productId) {
    params.push(filters.productId);
    conditions.push(
      `EXISTS (
         SELECT 1 FROM order_items fi
         WHERE fi.org_id = o.org_id
           AND fi.order_id = o.order_id
           AND fi.product_id = $${params.length}
       )`,
    );
  }
  if (filters.cursor) {
    const decoded = decodeOrderCursor(filters.cursor);
    params.push(decoded.orderDate);
    const dateIdx = params.length;
    params.push(decoded.orderId);
    const idIdx = params.length;
    conditions.push(`(o.order_date, o.order_id) < ($${dateIdx}::date, $${idIdx})`);
  }

  params.push(filters.limit + 1);
  const limitIdx = params.length;

  const res = await client.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    line_count: number;
    total_units: number;
    order_total: number;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city AS customer_city,
       COUNT(oi.line_number)::int AS line_count,
       COALESCE(SUM(oi.quantity), 0)::int AS total_units,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
     FROM orders o
     INNER JOIN customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     LEFT JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $${limitIdx}`,
    params,
  );

  const hasMore = res.rows.length > filters.limit;
  const pageRows = hasMore ? res.rows.slice(0, filters.limit) : res.rows;
  const lastRow = pageRows[pageRows.length - 1];

  return {
    organizationId,
    pageSize: pageRows.length,
    hasMore,
    nextCursor:
      hasMore && lastRow
        ? encodeOrderCursor({
            orderDate: lastRow.order_date,
            orderId: lastRow.order_id,
          })
        : null,
    orders: pageRows.map((row) => ({
      orderId: row.order_id,
      orderDate: row.order_date,
      status: row.status,
      customerId: row.customer_id,
      customerName: row.customer_name,
      customerCity: row.customer_city,
      lineCount: row.line_count,
      totalUnits: row.total_units,
      orderTotal: row.order_total,
    })),
  };
}

export async function runGetSalesSummary(
  client: Client,
  organizationId: string,
  options: {
    groupBy: "month" | "product" | "customer";
    fromDate?: string;
    toDate?: string;
    status: (typeof ORDER_STATUSES)[number];
    limit: number;
  },
) {
  const params: Array<string | number> = [organizationId, options.status];
  const conditions: string[] = ["o.org_id = $1", "o.status = $2"];

  if (options.fromDate) {
    params.push(options.fromDate);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (options.toDate) {
    params.push(options.toDate);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }

  const whereClause = conditions.join(" AND ");

  const totalsRes = await client.query<{
    order_count: number;
    total_units: number;
    total_revenue: number;
  }>(
    `SELECT
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::int AS total_units,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS total_revenue
     FROM orders o
     INNER JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClause}`,
    params,
  );

  const limitParamIndex = params.length + 1;
  const rowsParams = [...params, options.limit];

  let groupSql = "";
  if (options.groupBy === "month") {
    groupSql = `
      SELECT
        TO_CHAR(o.order_date, 'YYYY-MM') AS key,
        TO_CHAR(o.order_date, 'YYYY-MM') AS label,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS total_units,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      INNER JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
      ORDER BY key ASC
      LIMIT $${limitParamIndex}`;
  } else if (options.groupBy === "product") {
    groupSql = `
      SELECT
        p.product_id AS key,
        p.name AS label,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS total_units,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      INNER JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      INNER JOIN products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE ${whereClause}
      GROUP BY p.product_id, p.name
      ORDER BY revenue DESC, p.product_id ASC
      LIMIT $${limitParamIndex}`;
  } else {
    groupSql = `
      SELECT
        cu.customer_id AS key,
        cu.name AS label,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS total_units,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      INNER JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      INNER JOIN customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${whereClause}
      GROUP BY cu.customer_id, cu.name
      ORDER BY revenue DESC, cu.customer_id ASC
      LIMIT $${limitParamIndex}`;
  }

  const rowsRes = await client.query<{
    key: string;
    label: string;
    order_count: number;
    total_units: number;
    revenue: number;
  }>(groupSql, rowsParams);

  const summary = totalsRes.rows[0] ?? {
    order_count: 0,
    total_units: 0,
    total_revenue: 0,
  };

  return {
    organizationId,
    groupBy: options.groupBy,
    status: options.status,
    totals: {
      orderCount: summary.order_count,
      totalUnits: summary.total_units,
      totalRevenue: summary.total_revenue,
    },
    rows: rowsRes.rows.map((r) => ({
      key: r.key,
      label: r.label,
      orderCount: r.order_count,
      totalUnits: r.total_units,
      revenue: r.revenue,
    })),
  };
}

export async function runCreateOrder(
  client: Client,
  organizationId: string,
  input: {
    customerId: string;
    orderDate?: string;
    status: "paid" | "pending";
    items: Array<{ productId: string; quantity: number }>;
    clientDraftId?: string;
  },
) {
  if (input.clientDraftId) {
    const existingOrderRes = await client.query<{
      order_id: string;
      customer_id: string;
      customer_name: string;
      order_date: string;
      status: "paid" | "pending";
    }>(
      `SELECT o.order_id, o.customer_id, c.name AS customer_name, o.order_date::text AS order_date, o.status
       FROM orders o
       INNER JOIN customers c
         ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.org_id = $1 AND o.client_draft_id = $2
       LIMIT 1`,
      [organizationId, input.clientDraftId],
    );
    if (existingOrderRes.rows.length > 0) {
      const existing = existingOrderRes.rows[0];
      const existingItemsRes = await client.query<{
        line_number: number;
        product_id: string;
        product_name: string;
        quantity: number;
        unit_price: string;
      }>(
        `SELECT oi.line_number, oi.product_id, p.name AS product_name, oi.quantity, oi.unit_price::text AS unit_price
         FROM order_items oi
         INNER JOIN products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id = $2
         ORDER BY oi.line_number ASC`,
        [organizationId, existing.order_id],
      );
      let orderTotal = 0;
      const items = existingItemsRes.rows.map((row) => {
        const unitPrice = Number(row.unit_price);
        const lineTotal = Math.round(unitPrice * row.quantity * 100) / 100;
        orderTotal = Math.round((orderTotal + lineTotal) * 100) / 100;
        return {
          lineNumber: row.line_number,
          productId: row.product_id,
          productName: row.product_name,
          quantity: row.quantity,
          unitPrice,
          lineTotal,
        };
      });
      return {
        organizationId,
        orderId: existing.order_id,
        customerId: existing.customer_id,
        customerName: existing.customer_name,
        orderDate: existing.order_date,
        status: existing.status,
        orderTotal,
        items,
      };
    }
  }

  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new RecoverableToolError(
        `Duplicate productId "${item.productId}" in items; combine quantities into one line per product.`,
      );
    }
    seenProducts.add(item.productId);
  }

  const customerRes = await client.query<{ customer_id: string; name: string }>(
    `SELECT customer_id, name
     FROM customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [organizationId, input.customerId],
  );
  if (customerRes.rows.length === 0) {
    // Identical message whether the customer does not exist or belongs to another company.
    throw new RecoverableToolError("Customer not found.");
  }

  const productIds = input.items.map((item) => item.productId);
  const productsRes = await client.query<{
    product_id: string;
    name: string;
    catalog_price: string;
    active: boolean;
  }>(
    `SELECT product_id, name, catalog_price::text AS catalog_price, active
     FROM products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [organizationId, productIds],
  );

  const productsById = new Map(
    productsRes.rows.map((row) => [row.product_id, row]),
  );

  for (const item of input.items) {
    const product = productsById.get(item.productId);
    if (!product || !product.active) {
      // Identical message whether missing, inactive, or owned by another company.
      throw new RecoverableToolError(
        "One or more requested products were not found or are inactive.",
      );
    }
  }

  const orderId = `ord-${crypto.randomUUID().slice(0, 8)}`;
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);

  if (input.clientDraftId) {
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status, client_draft_id)
       VALUES ($1, $2, $3, $4::date, $5, $6)`,
      [
        organizationId,
        orderId,
        input.customerId,
        orderDate,
        input.status,
        input.clientDraftId,
      ],
    );
  } else {
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, $5)`,
      [organizationId, orderId, input.customerId, orderDate, input.status],
    );
  }

  const insertedItems: Array<{
    lineNumber: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }> = [];
  let orderTotal = 0;

  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i];
    const lineNumber = i + 1;
    const product = productsById.get(item.productId)!;
    const unitPrice = Number(product.catalog_price);

    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        organizationId,
        orderId,
        lineNumber,
        item.productId,
        item.quantity,
        product.catalog_price,
      ],
    );

    const lineTotal = Math.round(unitPrice * item.quantity * 100) / 100;
    orderTotal = Math.round((orderTotal + lineTotal) * 100) / 100;

    insertedItems.push({
      lineNumber,
      productId: item.productId,
      productName: product.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  return {
    organizationId,
    orderId,
    customerId: input.customerId,
    customerName: customerRes.rows[0].name,
    orderDate,
    status: input.status,
    orderTotal,
    items: insertedItems,
  };
}

export function registerSalesTools(
  server: McpServer,
  env: PostgresEnv & UserStateEnv,
  context: TenantContext,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect the sales database tables, columns, primary/foreign keys, and RLS setup without returning sample rows. Use this first when asked to explain the database design.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tenantKeyPattern: z.string(),
        deliberateDenormalization: z.string(),
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            normalFormRole: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                dataType: z.string(),
                nullable: z.boolean(),
              }),
            ),
            constraints: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                definition: z.string(),
              }),
            ),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      try {
        const schema = await forTenant(env, context, (client) =>
          runDescribeSchema(client),
        );
        return successResult(JSON.stringify(schema, null, 2), schema);
      } catch (err) {
        return errorResult(
          `Unable to describe schema: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Answer one of ten named Stockroom sales questions using fixed parameterized SQL inside an RLS-enforced transaction scoped to the signed-in user's organization.",
      inputSchema: z.object({
        question: BusinessQuestionSchema.describe(
          "Named sales question to answer.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .default(10)
          .describe("Maximum rows returned for ranked list questions (1-25)."),
      }),
      outputSchema: z.object({
        question: BusinessQuestionSchema,
        organizationId: z.string(),
        description: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ question, limit }) => {
      try {
        const effectiveLimit = limit ?? 10;
        const result = await forTenant(env, context, (client) =>
          runBusinessQuestion(
            client,
            context.organizationId,
            question,
            effectiveLimit,
          ),
        );
        return successResult(JSON.stringify(result, null, 2), result);
      } catch (err) {
        return errorResult(
          `Unable to answer business question: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs 3NF Designs",
      description:
        "Run the same sales analysis against unnormalized staging.flat_sales and normalized 3NF tables inside the signed-in user's RLS-enforced transaction.",
      inputSchema: z.object({
        aspect: ComparisonAspectSchema.optional()
          .default("data_anomalies")
          .describe("Comparison dimension to contrast flat_sales against 3NF."),
      }),
      outputSchema: z.object({
        aspect: ComparisonAspectSchema,
        organizationId: z.string(),
        summary: z.string(),
        flatDesignResults: z.unknown(),
        normalizedDesignResults: z.unknown(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async ({ aspect }) => {
      try {
        const selectedAspect = aspect ?? "data_anomalies";
        const result = await forTenant(env, context, (client) =>
          runCompareDesigns(client, context.organizationId, selectedAspect),
        );
        return successResult(JSON.stringify(result, null, 2), result);
      } catch (err) {
        return errorResult(
          `Unable to compare database designs: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders (Paginated)",
      description:
        "Show an interactive OrdersTable widget (with status badges and Next page pagination) listing orders for your signed-in company. Use this when the user asks to browse, view, or filter individual orders. Returns text JSON and structuredContent as fallback.",
      inputSchema: z.object({
        fromDate: IsoDateSchema.optional().describe(
          "Filter orders on or after YYYY-MM-DD.",
        ),
        toDate: IsoDateSchema.optional().describe(
          "Filter orders on or before YYYY-MM-DD.",
        ),
        customerId: z.string().trim().min(1).optional(),
        productId: z.string().trim().min(1).optional(),
        status: OrderStatusSchema.optional(),
        limit: z.number().int().min(1).max(25).optional().default(10),
        cursor: z.string().trim().min(1).optional(),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        pageSize: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            status: z.string(),
            customerId: z.string(),
            customerName: z.string(),
            customerCity: z.string(),
            lineCount: z.number().int(),
            totalUnits: z.number().int(),
            orderTotal: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
    },
    async (args) => {
      try {
        const page = await forTenant(env, context, (client) =>
          runListOrders(client, context.organizationId, {
            ...args,
            limit: args.limit ?? 10,
          }),
        );
        return successResult(JSON.stringify(page, null, 2), page);
      } catch (err) {
        if (err instanceof RecoverableToolError) {
          return errorResult(err.message);
        }
        return errorResult(
          `Unable to list orders: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Show an interactive SalesChart widget with KPI totals and revenue bars grouped by month, product, or customer for your signed-in company. Use this when the user asks for charts, trends, totals, or revenue breakdowns. Returns text JSON and structuredContent as fallback.",
      inputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        fromDate: IsoDateSchema.optional(),
        toDate: IsoDateSchema.optional(),
        status: OrderStatusSchema.optional().default("paid"),
        limit: z.number().int().min(1).max(25).optional().default(12),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        groupBy: z.enum(["month", "product", "customer"]),
        status: OrderStatusSchema,
        totals: z.object({
          orderCount: z.number().int(),
          totalUnits: z.number().int(),
          totalRevenue: z.number(),
        }),
        rows: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            orderCount: z.number().int(),
            totalUnits: z.number().int(),
            revenue: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
    },
    async (args) => {
      try {
        const summary = await forTenant(env, context, (client) =>
          runGetSalesSummary(client, context.organizationId, {
            groupBy: args.groupBy,
            fromDate: args.fromDate,
            toDate: args.toDate,
            status: args.status ?? "paid",
            limit: args.limit ?? 12,
          }),
        );
        return successResult(JSON.stringify(summary, null, 2), summary);
      } catch (err) {
        return errorResult(
          `Unable to compute sales summary: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form",
      description:
        "Show an interactive OrderForm widget preloaded with your signed-in company's customers and active products so the user can enter a new order and submit it to create_order. Use this when the user wants to place or create a new order without giving all IDs and quantities upfront.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string(),
        defaultDate: z.string(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            name: z.string(),
            city: z.string(),
          }),
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            catalogPrice: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async () => {
      try {
        const data = await forTenant(env, context, async (client) => {
          const customersRes = await client.query<{
            customer_id: string;
            name: string;
            city: string;
          }>(
            `SELECT customer_id, name, city
             FROM customers
             WHERE org_id = $1
             ORDER BY name ASC
             LIMIT 100`,
            [context.organizationId],
          );
          const productsRes = await client.query<{
            product_id: string;
            sku: string;
            name: string;
            catalog_price: string;
          }>(
            `SELECT product_id, sku, name, catalog_price::text AS catalog_price
             FROM products
             WHERE org_id = $1 AND active = TRUE
             ORDER BY name ASC
             LIMIT 100`,
            [context.organizationId],
          );
          return {
            organizationId: context.organizationId,
            defaultDate: new Date().toISOString().slice(0, 10),
            customers: customersRes.rows.map((r) => ({
              customerId: r.customer_id,
              name: r.name,
              city: r.city,
            })),
            products: productsRes.rows.map((r) => ({
              productId: r.product_id,
              sku: r.sku,
              name: r.name,
              catalogPrice: Number(r.catalog_price),
            })),
          };
        });
        return successResult(JSON.stringify(data, null, 2), data);
      } catch (err) {
        return errorResult(
          `Unable to load order form options: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new order and its line items in a single atomic transaction for your signed-in company, validating customer/products and snapshotting current catalog_price into unit_price.",
      inputSchema: z.object({
        customerId: z.string().trim().min(1, "customerId is required."),
        orderDate: IsoDateSchema.optional(),
        status: z.enum(["paid", "pending"]).optional().default("pending"),
        items: z
          .array(
            z.object({
              productId: z.string().trim().min(1, "productId is required."),
              quantity: z.number().int().min(1).max(10000),
            }),
          )
          .min(1, "Order must include at least one item.")
          .max(50, "Order may include at most 50 line items."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        orderId: z.string(),
        customerId: z.string(),
        customerName: z.string(),
        orderDate: z.string(),
        status: z.enum(["paid", "pending"]),
        orderTotal: z.number(),
        items: z.array(
          z.object({
            lineNumber: z.number().int(),
            productId: z.string(),
            productName: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
            lineTotal: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      try {
        const created = await forTenant(env, context, (client) =>
          runCreateOrder(client, context.organizationId, {
            customerId: args.customerId,
            orderDate: args.orderDate,
            status: args.status ?? "pending",
            items: args.items,
          }),
        );
        return successResult(JSON.stringify(created, null, 2), created);
      } catch (err) {
        if (err instanceof RecoverableToolError) {
          return errorResult(err.message);
        }
        return errorResult(
          `Unable to create order: ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );
}
