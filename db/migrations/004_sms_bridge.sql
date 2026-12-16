-- SMS bridge audit ledger. SMS is never treated as proof of payment.
CREATE TABLE IF NOT EXISTS sms_bridge_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_method VARCHAR(10) NOT NULL CHECK (payment_method IN ('bKash','Nagad')),
  transaction_id VARCHAR(40) NOT NULL,
  sender_number VARCHAR(11) NOT NULL,
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  raw_message TEXT NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','unmatched','matched_pending_review','credited','rejected')),
  request_id UUID REFERENCES add_balance_requests(id) ON DELETE SET NULL,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_method, transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_sms_bridge_events_status_time
  ON sms_bridge_events(status, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_bridge_events_request
  ON sms_bridge_events(request_id, received_at DESC);
