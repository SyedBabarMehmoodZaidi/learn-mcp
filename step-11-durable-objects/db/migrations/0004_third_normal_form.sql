-- Migration 0004: Third Normal Form (3NF) + deliberate unit_price snapshot
-- Rule: Remove transitive dependencies (no non-key column depends on another non-key column).
-- In staging.products_2nf, category_tax_rate depends on category_name rather than product_id.
-- Deliberate denormalization: order_items.unit_price is preserved at sale time so catalog price
-- increases never rewrite historical order revenue.

CREATE TABLE categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  tax_rate NUMERIC(5, 4) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price > 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id) ON DELETE RESTRICT
);

CREATE TABLE order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  -- Deliberate copy on purpose: captures unit price at the moment of sale
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_number),
  UNIQUE (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id) ON DELETE RESTRICT
);

CREATE INDEX idx_orders_org_customer ON orders (org_id, customer_id);
CREATE INDEX idx_orders_org_date ON orders (org_id, order_date);
CREATE INDEX idx_order_items_org_product ON order_items (org_id, product_id);

-- Extract normalized categories with authoritative tax rates
INSERT INTO categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (org_id, category_name)
  org_id,
  'cat-' || lower(regexp_replace(category_name, '[^a-zA-Z0-9]+', '-', 'g')) AS category_id,
  category_name,
  CASE category_name
    WHEN 'Hardware' THEN 0.1700
    WHEN 'Accessories' THEN 0.1200
    WHEN 'Networking' THEN 0.1500
    WHEN 'Furniture' THEN 0.1000
    ELSE category_tax_rate
  END AS tax_rate
FROM staging.products_2nf
ORDER BY org_id, category_name;

-- Move products into 3NF linking to categories by (org_id, category_id)
INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price)
SELECT
  p.org_id,
  p.product_id,
  c.category_id,
  upper(replace(p.product_id, 'prod-', 'SKU-')) AS sku,
  p.product_name,
  p.catalog_price
FROM staging.products_2nf p
INNER JOIN categories c
  ON c.org_id = p.org_id
 AND c.name = p.category_name;

-- Move atomic order items into final 3NF order_items, keeping historical sale unit_price
INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
SELECT
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
FROM staging.order_items_2nf;

-- Clean up intermediate 1NF/2NF transition tables while keeping staging.flat_sales for compare_designs
DROP TABLE staging.order_items_2nf;
DROP TABLE staging.products_2nf;
DROP TABLE staging.sales_1nf;
