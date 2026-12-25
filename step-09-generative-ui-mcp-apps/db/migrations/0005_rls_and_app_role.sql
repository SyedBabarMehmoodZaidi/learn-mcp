-- Migration 0005: Row-Level Security (FORCE RLS) + Least-Privilege Connector Role
-- Closes Lesson 19.8, 19.9, and 19.10 security boundaries:
--   1. Create least-privilege role `stockroom_app` in SQL with NOBYPASSRLS (never via Neon Console).
--   2. Grant only DML (SELECT, INSERT, UPDATE, DELETE) on business tables; revoke TRUNCATE & DDL.
--   3. ENABLE and FORCE ROW LEVEL SECURITY on every business table so even table owners cannot skip policies.
--   4. Fail closed when `app.tenant_id` is unset via `current_setting('app.tenant_id', true)`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH
      LOGIN
      NOBYPASSRLS
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END
$$;

-- Least-privilege schema access: connector can read/write rows but cannot alter schema objects.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM stockroom_app;
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Grant only row-level DML on business tables, never TRUNCATE, REFERENCES, or TRIGGER.
REVOKE ALL ON categories, customers, products, orders, order_items FROM PUBLIC, stockroom_app;
REVOKE ALL ON staging.flat_sales FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON staging.flat_sales TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE staging.flat_sales_row_id_seq TO stockroom_app;

-- Row-level security does not apply to TRUNCATE; revoke TRUNCATE from both connector and owner.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items, staging.flat_sales FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON categories, customers, products, orders, order_items, staging.flat_sales FROM CURRENT_USER;

-- Enable and FORCE Row-Level Security on every business table.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

-- Policies apply TO PUBLIC (all roles including owner and stockroom_app) with both USING and WITH CHECK.
-- Because current_setting(..., true) returns NULL when unset, org_id = NULL fails closed (0 rows / denied write).
DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
