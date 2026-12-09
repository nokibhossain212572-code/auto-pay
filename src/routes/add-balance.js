const router = require('express').Router();
const crypto = require('node:crypto');
const { pool } = require('../db');
const { auth } = require('../middleware/auth');
const { getEnv } = require('../runtime');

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
  if (!method || !validPhone(sender)) return res.status(400).json({ error: 'Choose bKash or Nagad and enter a valid 11-digit number.' });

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

    // A successful payment does not end the five-minute window early.
    // The user may create the next request only after the original expiry time.
    const userWindow = await client.query(
      "SELECT id,user_id,payment_method,sender_number,status,expires_at FROM add_balance_requests WHERE user_id=$1 AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [req.user.id]
    );
    if (userWindow.rows[0]) {
      const active = userWindow.rows[0];
      if (active.status === 'pending' && active.payment_method === method && active.sender_number === sender) {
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
      "INSERT INTO add_balance_requests(user_id,payment_method,sender_number,status,expires_at) VALUES($1,$2,$3,'pending',NOW()+INTERVAL '5 minutes') RETURNING id,payment_method,sender_number,status,created_at,expires_at",
      [req.user.id, method, sender]
    );
    await client.query('COMMIT');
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
      "SELECT id,payment_method,sender_number,status,amount,transaction_id,created_at,expires_at,credited_at FROM add_balance_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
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
      "SELECT id,payment_method,sender_number,status,amount,transaction_id,created_at,expires_at,credited_at FROM add_balance_requests WHERE id=$1 AND user_id=$2 LIMIT 1",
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

/* Legacy implementation retained below only as historical reference; route above always terminates. */
router.post('/sms-webhook-legacy-disabled', async (req, res, next) => {
  const configured = getEnv('SMS_RELAY_SECRET');
  const supplied = String(req.headers['x-sms-relay-secret'] || req.body.api_key || '');
  if (!configured || String(configured).length < 32 || !secureEqual(configured, supplied)) {
    return res.status(401).json({ error: 'SMS relay authentication failed' });
  }
  const payment = parseIncomingSms(req.body);
  if (!payment) return res.status(422).json({ ok: false, matched: false, error: 'Incoming payment SMS could not be safely parsed.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const event = await client.query(
      "INSERT INTO add_balance_sms_events(payment_method,transaction_id,sender_number,amount,raw_message,status) VALUES($1,$2,$3,$4,$5,'received') ON CONFLICT(payment_method,transaction_id) DO NOTHING RETURNING id",
      [payment.method, payment.trxId, payment.payer, payment.amount, payment.raw]
    );
    if (!event.rows[0]) {
      await client.query('ROLLBACK');
      return res.json({ ok: true, matched: false, duplicate: true, message: 'Transaction ID already processed.' });
    }

    const match = await client.query(
      "SELECT id,user_id FROM add_balance_requests WHERE payment_method=$1 AND sender_number=$2 AND status='pending' AND created_at<=NOW() AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [payment.method, payment.payer]
    );
    if (!match.rows[0]) {
      await client.query(
        "UPDATE add_balance_sms_events SET status='unmatched' WHERE payment_method=$1 AND transaction_id=$2",
        [payment.method, payment.trxId]
      );
      await client.query('COMMIT');
      return res.json({ ok: true, matched: false, message: 'No active five-minute request for this exact sender number and payment method.' });
    }

    const wallet = await client.query(
      'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [payment.amount, match.rows[0].user_id]
    );
    if (!wallet.rows[0]) throw new Error('Wallet not found for matched Add Balance request.');

    const reference = ('MFS-' + payment.method.toUpperCase() + '-' + payment.trxId).slice(0, 120);
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
      [match.rows[0].user_id, payment.amount, wallet.rows[0].balance, reference, payment.method + ' Add Balance auto-credit', JSON.stringify({ addBalanceRequestId: match.rows[0].id, transactionId: payment.trxId, senderNumber: payment.payer })]
    );
    await client.query(
      "UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3",
      [payment.amount, payment.trxId, match.rows[0].id]
    );
    await client.query(
      "UPDATE add_balance_sms_events SET status='credited',request_id=$1 WHERE payment_method=$2 AND transaction_id=$3",
      [match.rows[0].id, payment.method, payment.trxId]
    );
    await client.query('COMMIT');
    return res.json({ ok: true, matched: true, credited: true, amount: Number(payment.amount), transaction_id: payment.trxId });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.json({ ok: true, matched: false, duplicate: true });
    return next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
