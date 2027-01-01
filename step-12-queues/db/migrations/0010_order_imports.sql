-- Step 12: Background bulk order imports via Cloudflare Queues.
-- Stores per-company import job tracking and per-row error details under FORCE RLS,
-- and adds an idempotency key on orders so at-least-once queue delivery never creates duplicates.

CREATE TABLE IF NOT EXISTS imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_rows INTEGER NOT NULL DEFAULT 0,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  failed_rows INTEGER NOT NULL DEFAULT 0,
  refused_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id),
  CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  CHECK (total_rows >= 0),
  CHECK (processed_rows >= 0),
  CHECK (failed_rows >= 0)
);

CREATE INDEX IF NOT EXISTS idx_imports_org_user_created
  ON imports (org_id, started_by_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS import_row_errors (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES imports (org_id, import_id)
    ON DELETE CASCADE,
  CHECK (row_number >= 1)
);

-- Tracks which rows of an import succeeded idempotently so duplicate queue deliveries
-- never double-count processed_rows or insert duplicate orders.
CREATE TABLE IF NOT EXISTS import_row_results (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  order_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES imports (org_id, import_id)
    ON DELETE CASCADE,
  CHECK (row_number >= 1)
);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_import_row
  ON orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON imports;
CREATE POLICY tenant_isolation ON imports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_row_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_row_errors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_row_errors;
CREATE POLICY tenant_isolation ON import_row_errors
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_row_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_row_results;
CREATE POLICY tenant_isolation ON import_row_results
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports TO stockroom_app;
REVOKE TRUNCATE ON TABLE imports FROM stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE import_row_errors TO stockroom_app;
REVOKE TRUNCATE ON TABLE import_row_errors FROM stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE import_row_results TO stockroom_app;
REVOKE TRUNCATE ON TABLE import_row_results FROM stockroom_app;
