-- Migration 0002: First Normal Form (1NF)
-- Rule: Every cell holds a single atomic value; no repeating/comma-separated product lists;
-- every row has a composite primary key (org_id, order_id, line_number).

CREATE TABLE staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL CHECK (product_id NOT LIKE '%,%'),
  product_name TEXT NOT NULL CHECK (product_name NOT LIKE '%,%'),
  category_name TEXT NOT NULL CHECK (category_name NOT LIKE '%,%'),
  category_tax_rate NUMERIC(5, 4) NOT NULL,
  catalog_unit_price NUMERIC(10, 2) NOT NULL,
  sale_unit_price NUMERIC(10, 2) NOT NULL CHECK (sale_unit_price > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

-- Copy rows that already contain a single atomic product per line
INSERT INTO staging.sales_1nf (
  org_id,
  order_id,
  line_number,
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
  org_id,
  order_id,
  ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY row_id) AS line_number,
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
WHERE product_id NOT LIKE '%,%';

-- Split the multi-product 1NF-violating cells into atomic product rows
INSERT INTO staging.sales_1nf (
  org_id,
  order_id,
  line_number,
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
) VALUES
  ('demo-stockroom', 'ord-1008', 1, '2025-05-14', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-keyboard', 'Mechanical Keyboard', 'Accessories', 0.1200, 110.00, 110.00, 1),
  ('demo-stockroom', 'ord-1008', 2, '2025-05-14', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-mouse', 'Wireless Mouse', 'Accessories', 0.1200, 35.00, 35.00, 1),
  ('demo-stockroom', 'ord-1015', 1, '2025-09-10', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-dock', 'USB-C Pro Dock', 'Hardware', 0.1700, 130.00, 130.00, 2),
  ('demo-stockroom', 'ord-1015', 2, '2025-09-10', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-webcam', 'HD Webcam', 'Accessories', 0.1200, 60.00, 60.00, 2);
