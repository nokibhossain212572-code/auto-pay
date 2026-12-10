const router = require('express').Router();
const { pool } = require('../db');
const { auth } = require('../middleware/auth');
const { notifyAdmin } = require('../services/notifications');

const normalizePhone = value => String(value || '').replace(/[^0-9]/g, '').slice(-11);
const validPhone = value => /^01[3-9]\d{8}$/.test(value);
const validAmount = value => Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 1000000;

function secureEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseIncomingSms(body) {
  const raw = String(body.raw_message || body.message || '').slice(0, 5000);
  const methodRaw = String(body.payment_method || body.method || '').toLowerCase();
  const method = /nagad/.test(methodRaw) || /nagad/i.test(raw) ? 'Nagad'
    : (/bkash/.test(methodRaw) || /bkash/i.test(raw) ? 'bKash' : '');
  if (!method || !/received|cash\s*in/i.test(raw)) return null;

  const amountMatch = raw.match(/(?:Amount\s*:\s*Tk|received\s+Tk|Cash\s*In\s*Received\.?\s*Amount\s*:\s*Tk)\s*([\d,]+(?:\.\d{1,2})?)/i);
  const trxMatch = raw.match(/(?:TrxID|TxnID)\s*[: ]\s*([A-Z0-9]{4,40})/i);
  const phoneMatch = raw.match(/(?:from|sender|uddokta)\s*[: ]?\s*(01[3-9]\d{8})/i);
  const payer = normalizePhone(phoneMatch?.[1] || body.payer_number || body.sender);
  const amountText = amountMatch?.[1]?.replace(/,/g, '');
  const amount = Number(amountText);
  const trxId = String(trxMatch?.[1] || body.trx_id || body.transaction_id || '').trim().toUpperCase();
  if (!validPhone(payer) || !validAmount(amount) || !/^[A-Z0-9_-]{4,40}$/.test(trxId)) return null;
  return { method, payer, amount: amount.toFixed(2), trxId, raw };
}

// Create a five-minute, sender-number-bound Add Balance request.
router.post('/requests', auth, async (req, res, next) => {
  const method = req.body.payment_method === 'Nagad' ? 'Nagad'
    : req.body.payment_method === 'bKash' ? 'bKash' : '';
  const sender = normalizePhone(req.body.sender_number);
  const requestedAmount = Number(req.body.requested_amount);
  const limitsResult = await pool.query("SELECT payload FROM admin_content WHERE kind='app_settings' AND content_key='platform_limits' LIMIT 1");
  const limits = limitsResult.rows[0]?.payload || {};
  const minDeposit = Number.isFinite(Number(limits.minDeposit)) ? Math.max(0, Number(limits.minDeposit)) : 50;
  const maxDeposit = 50000;
  if (!method || !validPhone(sender) || !validAmount(requestedAmount) || requestedAmount < minDeposit || requestedAmount > maxDeposit) return res.status(400).json({ error: 'Choose bKash or Nagad, enter a valid sender number and an amount between Tk ' + minDeposit.toFixed(2) + ' and Tk ' + maxDeposit.toFixed(2) + '.' });

  const configuredMethod = await pool.query(
    "SELECT enabled,payload FROM admin_content WHERE kind='payment_methods' AND content_key=$1 LIMIT 1",
    [method.toLowerCase()]
  );
  const methodConfig = configuredMethod.rows[0];
  const receiverNumber = normalizePhone(methodConfig?.payload?.number);
  if (!methodConfig?.enabled || !validPhone(receiverNumber)) {
    return res.status(503).json({ error: 'This Add Balance payment method is not enabled or configured by the administrator.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize requests per user and sender so the five-minute cooldown cannot be bypassed.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['user:' + req.user.id]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['sender:' + sender]);
    await client.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE user_id=$1 AND status='pending' AND expires_at<=NOW()", [req.user.id]);
    await client.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE sender_number=$1 AND status='pending' AND expires_at<=NOW()", [sender]);

    // Only an actually pending request holds the five-minute window.
    // Once payment is successful, the next Add Balance request can start immediately.
    const userWindow = await client.query(
      "SELECT id,user_id,payment_method,sender_number,status,requested_amount,expires_at FROM add_balance_requests WHERE user_id=$1 AND status='pending' AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [req.user.id]
    );
    if (userWindow.rows[0]) {
      const active = userWindow.rows[0];
      if (active.status === 'pending' && active.payment_method === method && active.sender_number === sender && Number(active.requested_amount) === Number(requestedAmount)) {
        await client.query('ROLLBACK');
        return res.json({ ok: true, reused: true, request: active });
      }
      const remaining = Math.max(1, Math.ceil((new Date(active.expires_at).getTime() - Date.now()) / 1000));
      await client.query('ROLLBACK');
      return res.status(429).json({
        error: 'আগের Add Balance Request-এর ৫ মিনিট শেষ হলে আবার নতুন Request করতে পারবেন।',
        retry_after_seconds: remaining,
        retry_at: active.expires_at,
        request: { status: active.status, expires_at: active.expires_at }
      });
    }

    const existing = await client.query(
      "SELECT id,user_id,payment_method,expires_at FROM add_balance_requests WHERE sender_number=$1 AND status='pending' AND expires_at>NOW() LIMIT 1",
      [sender]
    );
    if (existing.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'এই নম্বরের জন্য অন্য একটি ৫ মিনিটের Request এখনো চালু আছে।', request: { expires_at: existing.rows[0].expires_at } });
    }
    const inserted = await client.query(
      "INSERT INTO add_balance_requests(user_id,payment_method,sender_number,requested_amount,status,expires_at) VALUES($1,$2,$3,$4,'pending',NOW()+INTERVAL '5 minutes') RETURNING id,payment_method,sender_number,requested_amount,status,created_at,expires_at",
      [req.user.id, method, sender, requestedAmount]
    );
    await client.query('COMMIT');
    void notifyAdmin({ event: 'New Add Balance request', amount: Number(requestedAmount), message: method + ' Add Balance request from ' + sender + ' for Tk ' + requestedAmount.toFixed(2) + '. Request ID: ' + inserted.rows[0].id }).catch(() => {});
    return res.status(201).json({ ok: true, request: inserted.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client.release();
  }
});

router.get('/requests/current', auth, async (req, res, next) => {
  try {
    await pool.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE user_id=$1 AND status='pending' AND expires_at<=NOW()", [req.user.id]);
    const q = await pool.query(
      "SELECT r.id,r.payment_method,r.sender_number,r.status,r.requested_amount,r.amount,r.transaction_id,r.created_at,r.expires_at,r.credited_at,(SELECT e.status FROM sms_bridge_events e WHERE e.request_id=r.id ORDER BY e.received_at DESC LIMIT 1) AS sms_review_status FROM add_balance_requests r WHERE r.user_id=$1 ORDER BY r.created_at DESC LIMIT 1",
      [req.user.id]
    );
    res.json({ ok: true, request: q.rows[0] || null });
  } catch (error) { next(error); }
});

router.get('/requests/:id/status', auth, async (req, res, next) => {
  try {
    await pool.query(
      "UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE id=$1 AND user_id=$2 AND status='pending' AND expires_at<=NOW()",
      [req.params.id, req.user.id]
    );
    const q = await pool.query(
      "SELECT r.id,r.payment_method,r.sender_number,r.status,r.amount,r.transaction_id,r.created_at,r.expires_at,r.credited_at,(SELECT e.status FROM sms_bridge_events e WHERE e.request_id=r.id ORDER BY e.received_at DESC LIMIT 1) AS sms_review_status FROM add_balance_requests r WHERE r.id=$1 AND r.user_id=$2 LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (!q.rows[0]) return res.status(404).json({ error: 'Add Balance request not found.' });
    res.json({ ok: true, request: q.rows[0] });
  } catch (error) { next(error); }
});

// Called only by the trusted Android SMS relay on the phone receiving the MFS SMS.
router.post('/sms-webhook', async (_req, res) => {
  return res.status(410).json({ error: 'Legacy SMS auto-credit is disabled. Use /api/sms-bridge/verify; SMS events require independent admin verification.' });
});

module.exports = router;
