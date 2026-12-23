-- Migration 0006: Per-company settings with FORCE ROW LEVEL SECURITY
-- Stores company-level rules/preferences inside each tenant database (shared or dedicated).

CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT NOT NULL PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 10000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON company_settings FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings TO stockroom_app;

-- Row-level security does not apply to TRUNCATE; revoke it from both roles.
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON company_settings;
CREATE POLICY tenant_isolation ON company_settings
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
