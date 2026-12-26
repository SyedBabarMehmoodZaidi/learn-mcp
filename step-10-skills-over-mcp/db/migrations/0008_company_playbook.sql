-- Migration 0008: Per-company playbook data for Step 10 Skills over MCP
-- Stores admin-edited targets, product terms, and sign-off steps as plain data
-- inside each tenant database (shared or dedicated) under FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS company_playbook (
  org_id TEXT NOT NULL PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 1000),
  product_terms TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1000),
  sign_off_steps TEXT NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 1000),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Least-privilege DML grants for the NOBYPASSRLS connector role.
REVOKE ALL ON company_playbook FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbook TO stockroom_app;

-- Row-level security does not apply to TRUNCATE; revoke it from both roles.
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM CURRENT_USER;

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON company_playbook;
CREATE POLICY tenant_isolation ON company_playbook
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
