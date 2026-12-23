-- Migration 0003: Second Normal Form (2NF)
-- Rule: Every non-key column must depend on the WHOLE primary key (org_id, order_id, line_number),
-- not on a partial key such as customer_id, order_id, or product_id alone.

CREATE TABLE customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (position('@' IN email) > 1),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paid', 'pending', 'cancelled', 'refunded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE staging.products_2nf (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, product_id) REFERENCES staging.products_2nf (org_id, product_id) ON DELETE RESTRICT
);

-- Keep one authoritative row per customer using their latest order's city/name
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, customer_id, order_date DESC, line_number DESC;

-- One row per order
INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  customer_id,
  order_date,
  order_status
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_number ASC;

-- One row per product (still has 3NF transitive dependency category_name -> category_tax_rate)
INSERT INTO staging.products_2nf (
  org_id,
  product_id,
  product_name,
  category_name,
  category_tax_rate,
  catalog_price
)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  product_name,
  category_name,
  category_tax_rate,
  catalog_unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_id, order_date DESC, line_number DESC;

-- Order lines now reference orders and products_2nf with composite tenant keys
INSERT INTO staging.order_items_2nf (
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
)
SELECT
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  sale_unit_price
FROM staging.sales_1nf;
