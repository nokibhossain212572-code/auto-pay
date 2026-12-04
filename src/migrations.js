const { pool } = require('./db');

const SERVCUL_OPERATIONS_SQL = \`
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_servcul_user_id_key;
CREATE TABLE IF NOT EXISTS servcul_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  operation VARCHAR(12) NOT NULL CHECK (operation IN ('deposit','payout')),
  idempotency_key VARCHAR(100) NOT NULL,
  player_id VARCHAR(100) NOT NULL,
  amount NUMERIC(18,2) CHECK (amount IS NULL OR amount > 0),
  status VARCHAR(20) NOT NULL CHECK (status IN ('processing','successful','failed','unknown')),
  provider_response JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_servcul_operations_user_created
  ON servcul_operations(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_servcul_operations_status
  ON servcul_operations(status, updated_at);
CREATE TABLE IF NOT EXISTS admin_content (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind VARCHAR(32) NOT NULL CHECK (kind IN ('app_settings','payment_methods','notices','banners','features','notifications')),
  content_key VARCHAR(80) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(kind,content_key)
);
CREATE INDEX IF NOT EXISTS idx_admin_content_kind ON admin_content(kind,sort_order);

let migrationPromise;

function ensureSchema() {
  if (!migrationPromise) {
    migrationPromise = pool.query(SERVCUL_OPERATIONS_SQL).catch(error => {
      migrationPromise = null;
      throw error;
    });
  }
  return migrationPromise;
}

module.exports = { ensureSchema };
