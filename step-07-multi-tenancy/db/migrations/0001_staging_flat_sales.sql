-- Migration 0001: Staging flat_sales table (unnormalized spreadsheet import)
-- Purpose: Demonstrate 1NF (multi-product cells), 2NF (repeated customer/product facts),
-- 3NF (transitive category -> tax_rate dependency), and update/insert/delete anomalies.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL,
  catalog_unit_price NUMERIC(10, 2) NOT NULL,
  sale_unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL
);

CREATE INDEX idx_flat_sales_org_id ON staging.flat_sales (org_id);

INSERT INTO staging.flat_sales (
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
) VALUES
  -- January 2025 (note Nadia in Lahore initially; legacy dock name; lower early prices)
  ('demo-stockroom', 'ord-1001', '2025-01-08', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Lahore', 'prod-monitor', '27-inch 4K Monitor', 'Hardware', 0.1700, 380.00, 380.00, 1),
  ('demo-stockroom', 'ord-1001', '2025-01-08', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Lahore', 'prod-dock', 'USB-C Dock (Legacy)', 'Hardware', 0.1700, 120.00, 120.00, 2),
  ('demo-stockroom', 'ord-1002', '2025-01-19', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-keyboard', 'Mechanical Keyboard', 'Accessories', 0.1000, 110.00, 110.00, 2),
  -- February 2025
  ('demo-stockroom', 'ord-1003', '2025-02-05', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-chair', 'Ergonomic Desk Chair', 'Furniture', 0.1000, 310.00, 310.00, 2),
  ('demo-stockroom', 'ord-1004', '2025-02-18', 'paid', 'cust-omar', 'Omar Farooq', 'omar@atlasdist.example', 'Lahore', 'prod-router', 'Wi-Fi 6E Router', 'Networking', 0.1500, 220.00, 220.00, 1),
  ('demo-stockroom', 'ord-1004', '2025-02-18', 'paid', 'cust-omar', 'Omar Farooq', 'omar@atlasdist.example', 'Lahore', 'prod-switch', '8-Port Gigabit Switch', 'Networking', 0.1500, 85.00, 85.00, 2),
  -- March 2025
  ('demo-stockroom', 'ord-1005', '2025-03-11', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Lahore', 'prod-webcam', 'HD Webcam', 'Accessories', 0.1000, 55.00, 55.00, 3),
  ('demo-stockroom', 'ord-1005', '2025-03-11', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Lahore', 'prod-mouse', 'Wireless Mouse', 'Accessories', 0.1200, 35.00, 35.00, 3),
  -- April 2025
  ('demo-stockroom', 'ord-1006', '2025-04-04', 'paid', 'cust-ayesha', 'Ayesha Malik', 'ayesha@harborhouse.example', 'Faisalabad', 'prod-monitor', '27-inch 4K Monitor', 'Hardware', 0.1700, 380.00, 380.00, 2),
  ('demo-stockroom', 'ord-1007', '2025-04-22', 'refunded', 'cust-zainab', 'Zainab Raza', 'zainab@crescentmart.example', 'Multan', 'prod-chair', 'Ergonomic Desk Chair', 'Furniture', 0.1000, 310.00, 310.00, 1),
  -- May 2025 (1NF violation: two products jammed into one spreadsheet row)
  ('demo-stockroom', 'ord-1008', '2025-05-14', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-keyboard, prod-mouse', 'Mechanical Keyboard, Wireless Mouse', 'Accessories', 0.1200, 145.00, 145.00, 1),
  ('demo-stockroom', 'ord-1009', '2025-05-27', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-router', 'Wi-Fi 6E Router', 'Networking', 0.1500, 220.00, 220.00, 2),
  -- June 2025 (Nadia moved from Lahore -> Karachi; old rows still say Lahore = update anomaly)
  ('demo-stockroom', 'ord-1010', '2025-06-09', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-monitor', '27-inch 4K Monitor', 'Hardware', 0.1700, 380.00, 380.00, 2),
  ('demo-stockroom', 'ord-1010', '2025-06-09', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-dock', 'USB-C Pro Dock', 'Hardware', 0.1700, 130.00, 130.00, 2),
  -- July 2025 (Catalog price increase on Keyboard 110 -> 120, Mouse 35 -> 40, Webcam 55 -> 60)
  ('demo-stockroom', 'ord-1011', '2025-07-06', 'paid', 'cust-omar', 'Omar Farooq', 'omar@atlasdist.example', 'Lahore', 'prod-keyboard', 'Mechanical Keyboard', 'Accessories', 0.1200, 120.00, 120.00, 4),
  ('demo-stockroom', 'ord-1012', '2025-07-21', 'paid', 'cust-ayesha', 'Ayesha Malik', 'ayesha@harborhouse.example', 'Faisalabad', 'prod-chair', 'Ergonomic Desk Chair', 'Furniture', 0.1000, 310.00, 310.00, 3),
  -- August 2025
  ('demo-stockroom', 'ord-1013', '2025-08-12', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-switch', '8-Port Gigabit Switch', 'Networking', 0.1500, 85.00, 85.00, 5),
  ('demo-stockroom', 'ord-1014', '2025-08-25', 'pending', 'cust-zainab', 'Zainab Raza', 'zainab@crescentmart.example', 'Multan', 'prod-webcam', 'HD Webcam', 'Accessories', 0.1200, 60.00, 60.00, 2),
  -- September 2025 (1NF violation: multi-product & multi-category cell)
  ('demo-stockroom', 'ord-1015', '2025-09-10', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-dock, prod-webcam', 'USB-C Pro Dock, HD Webcam', 'Hardware, Accessories', 0.1700, 190.00, 190.00, 2),
  ('demo-stockroom', 'ord-1016', '2025-09-24', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-monitor', '27-inch 4K Monitor', 'Hardware', 0.1700, 380.00, 380.00, 1),
  -- October 2025
  ('demo-stockroom', 'ord-1017', '2025-10-07', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-keyboard', 'Mechanical Keyboard', 'Accessories', 0.1200, 120.00, 120.00, 3),
  ('demo-stockroom', 'ord-1017', '2025-10-07', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-mouse', 'Wireless Mouse', 'Accessories', 0.1200, 40.00, 40.00, 3),
  ('demo-stockroom', 'ord-1018', '2025-10-20', 'paid', 'cust-omar', 'Omar Farooq', 'omar@atlasdist.example', 'Lahore', 'prod-router', 'Wi-Fi 6E Router', 'Networking', 0.1500, 220.00, 220.00, 2),
  -- November 2025
  ('demo-stockroom', 'ord-1019', '2025-11-05', 'paid', 'cust-ayesha', 'Ayesha Malik', 'ayesha@harborhouse.example', 'Faisalabad', 'prod-dock', 'USB-C Pro Dock', 'Hardware', 0.1700, 130.00, 130.00, 4),
  ('demo-stockroom', 'ord-1020', '2025-11-18', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-chair', 'Ergonomic Desk Chair', 'Furniture', 0.1000, 310.00, 310.00, 2),
  ('demo-stockroom', 'ord-1020', '2025-11-18', 'paid', 'cust-nadia', 'Nadia Khan', 'nadia@beaconretail.example', 'Karachi', 'prod-keyboard', 'Mechanical Keyboard', 'Accessories', 0.1200, 120.00, 120.00, 2),
  -- December 2025
  ('demo-stockroom', 'ord-1021', '2025-12-03', 'paid', 'cust-bilal', 'Bilal Ahmed', 'bilal@crestsupply.example', 'Islamabad', 'prod-monitor', '27-inch 4K Monitor', 'Hardware', 0.1700, 380.00, 380.00, 3),
  ('demo-stockroom', 'ord-1022', '2025-12-15', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-switch', '8-Port Gigabit Switch', 'Networking', 0.1500, 85.00, 85.00, 4),
  ('demo-stockroom', 'ord-1022', '2025-12-15', 'paid', 'cust-sana', 'Sana Tariq', 'sana@meridiangoods.example', 'Karachi', 'prod-mouse', 'Wireless Mouse', 'Accessories', 0.1200, 40.00, 40.00, 4);
