const { pool } = require('./db');

const SERVCUL_OPERATIONS_SQL = `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_servcul_user_id_key;\nCREATE TABLE IF NOT EXISTS servcul_operations (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,\n  operation VARCHAR(12) NOT NULL CHECK (operation IN ('deposit','payout')),\n  idempotency_key VARCHAR(100) NOT NULL,\n  player_id VARCHAR(100) NOT NULL,\n  amount NUMERIC(18,2) CHECK (amount IS NULL OR amount > 0),\n  status VARCHAR(20) NOT NULL CHECK (status IN ('processing','credit_pending','successful','failed','unknown','rate_limited')),\n  provider_response JSONB NOT NULL DEFAULT '{}'::jsonb,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  UNIQUE(user_id, operation, idempotency_key)\n);\nCREATE INDEX IF NOT EXISTS idx_servcul_operations_user_created ON servcul_operations(user_id, created_at DESC);\nCREATE INDEX IF NOT EXISTS idx_servcul_operations_status ON servcul_operations(status, updated_at);
-- Existing deployments created the older four-state constraint. Replace it so a provider-confirmed payout can be safely queued for exactly-once wallet credit.
ALTER TABLE servcul_operations DROP CONSTRAINT IF EXISTS servcul_operations_status_check;
ALTER TABLE servcul_operations ADD CONSTRAINT servcul_operations_status_check CHECK (status IN ('processing','credit_pending','successful','failed','unknown','rate_limited'));\nCREATE TABLE IF NOT EXISTS admin_content (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  kind VARCHAR(32) NOT NULL CHECK (kind IN ('app_settings','payment_methods','notices','banners','features','notifications')),\n  content_key VARCHAR(80) NOT NULL,\n  payload JSONB NOT NULL DEFAULT '{}'::jsonb,\n  enabled BOOLEAN NOT NULL DEFAULT TRUE,\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n  UNIQUE(kind,content_key)\n);\nCREATE INDEX IF NOT EXISTS idx_admin_content_kind ON admin_content(kind,sort_order);
CREATE TABLE IF NOT EXISTS sms_relay_pairing_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash CHAR(64) NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sms_relay_pairing_codes_expiry ON sms_relay_pairing_codes(expires_at) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS sms_relay_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(80) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sms_relay_devices_active ON sms_relay_devices(created_at DESC) WHERE revoked_at IS NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id) ON DELETE SET NULL;
UPDATE users SET referral_code='AP'||upper(substr(replace(id::text,'-',''),1,10)) WHERE referral_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code) WHERE referral_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);\nALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;\nCREATE INDEX IF NOT EXISTS idx_users_last_login_at ON users(last_login_at DESC);\nCREATE TABLE IF NOT EXISTS add_balance_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_method VARCHAR(10) NOT NULL CHECK (payment_method IN ('bKash','Nagad')),
  sender_number VARCHAR(11) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','successful','expired')),
  amount NUMERIC(18,2) CHECK (amount IS NULL OR amount > 0),
  transaction_id VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  credited_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_add_balance_requests_user_created ON add_balance_requests(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_add_balance_requests_match ON add_balance_requests(payment_method,sender_number,status,expires_at);\nALTER TABLE add_balance_requests ADD COLUMN IF NOT EXISTS requested_amount NUMERIC(18,2);\nUPDATE add_balance_requests SET requested_amount=amount WHERE requested_amount IS NULL AND amount IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_add_balance_one_active_sender ON add_balance_requests(sender_number) WHERE status='pending';
CREATE TABLE IF NOT EXISTS add_balance_sms_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_method VARCHAR(10) NOT NULL CHECK (payment_method IN ('bKash','Nagad')),
  transaction_id VARCHAR(40) NOT NULL,
  sender_number VARCHAR(11) NOT NULL,
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  raw_message TEXT NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'received' CHECK (status IN ('received','unmatched','credited')),
  request_id UUID REFERENCES add_balance_requests(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_method,transaction_id)
);
CREATE TABLE IF NOT EXISTS sms_bridge_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_method VARCHAR(10) NOT NULL CHECK (payment_method IN ('bKash','Nagad')),
  transaction_id VARCHAR(40) NOT NULL,
  sender_number VARCHAR(11) NOT NULL,
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  raw_message TEXT NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'received' CHECK (status IN ('received','unmatched','matched_pending_review','credited','rejected')),
  request_id UUID REFERENCES add_balance_requests(id) ON DELETE SET NULL,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_method,transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_sms_bridge_events_status_time ON sms_bridge_events(status,received_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_bridge_events_request ON sms_bridge_events(request_id,received_at DESC);`;


// Restore six-digit public account IDs and atomic wallet-to-wallet transfers.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_code VARCHAR(6);
UPDATE users u SET account_code=(100000 + floor(random()*900000))::int::text
WHERE account_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_account_code_unique ON users(account_code);
CREATE TABLE IF NOT EXISTS wallet_transfers (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 sender_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 amount NUMERIC(18,2) NOT NULL CHECK(amount>0),
 idempotency_key VARCHAR(100) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(sender_user_id,idempotency_key),
 CHECK(sender_user_id<>recipient_user_id)
);
CREATE INDEX IF NOT EXISTS idx_wallet_transfers_recipient_created ON wallet_transfers(recipient_user_id,created_at DESC);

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
