const { pool } = require('./db');

const SERVCUL_OPERATIONS_SQL = `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_servcul_user_id_key;\nCREATE TABLE IF NOT EXISTS servcul_operations (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,\n  operation VARCHAR(12) NOT NULL CHECK (operation IN ('deposit','payout')),\n  idempotency_key VARCHAR(100) NOT NULL,\n  player_id VARCHAR(100) NOT NULL,\n  amount NUMERIC(18,2) CHECK (amount IS NULL OR amount > 0),\n  status VARCHAR(20) NOT NULL CHECK (status IN ('processing','successful','failed','unknown')),\n  provider_response JSONB NOT NULL DEFAULT '{}'::jsonb,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  UNIQUE(user_id, operation, idempotency_key)\n);\nCREATE INDEX IF NOT EXISTS idx_servcul_operations_user_created ON servcul_operations(user_id, created_at DESC);\nCREATE INDEX IF NOT EXISTS idx_servcul_operations_status ON servcul_operations(status, updated_at);\nCREATE TABLE IF NOT EXISTS admin_content (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  kind VARCHAR(32) NOT NULL CHECK (kind IN ('app_settings','payment_methods','notices','banners','features','notifications')),\n  content_key VARCHAR(80) NOT NULL,\n  payload JSONB NOT NULL DEFAULT '{}'::jsonb,\n  enabled BOOLEAN NOT NULL DEFAULT TRUE,\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  UNIQUE(kind,content_key)\n);\nCREATE INDEX IF NOT EXISTS idx_admin_content_kind ON admin_content(kind,sort_order);
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id) ON DELETE SET NULL;
UPDATE users SET referral_code='AP'||upper(substr(replace(id::text,'-',''),1,10)) WHERE referral_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code) WHERE referral_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);\nALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;\nCREATE INDEX IF NOT EXISTS idx_users_last_login_at ON users(last_login_at DESC);`;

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
