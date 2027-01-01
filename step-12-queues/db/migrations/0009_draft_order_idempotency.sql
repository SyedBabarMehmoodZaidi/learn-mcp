-- Migration 0009: Idempotency key for draft-order submission (Step 11)
-- Ensures retrying submit_draft after a transient network error cannot create duplicate orders.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS client_draft_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_client_draft_id
  ON orders (org_id, client_draft_id)
  WHERE client_draft_id IS NOT NULL;
