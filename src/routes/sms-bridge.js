const router = require('express').Router();
const crypto = require('node:crypto');
const { pool } = require('../db');
const { getEnv } = require('../runtime');
const { auth, admin } = require('../middleware/auth');
const { notifyAdmin } = require('../services/notifications');

function secretDigest(value) {
  // Keep the dedicated SMS pepper whenever it is valid. If an older deployment
  // has a missing/short SMS_RELAY_SECRET, derive the SMS namespace from the
  // already-required high-entropy JWT_SECRET so pairing-code creation still
  // works without rotating any existing device-token hashes made with a valid
  // SMS_RELAY_SECRET.
  const smsPepper = getEnv('SMS_RELAY_SECRET');
  const jwtPepper = getEnv('JWT_SECRET');
  const pepper = smsPepper && String(smsPepper).length >= 32 ? smsPepper : jwtPepper;
  if (!pepper || String(pepper).length < 32) throw new Error('SMS relay signing secret is unavailable');
  return crypto.createHmac('sha256', String(pepper)).update(String(value)).digest('hex');
}
async function deviceAuth(req, res, next) {
  try {
    const token = String(req.headers['x-sms-device-token'] || '');
    if (token.length < 40 || token.length > 200) return res.status(401).json({ error: 'Device pairing required' });
    const hash = secretDigest(token);
    // Read the device without taking a write lock for every incoming SMS.
    // Refresh last_seen at most once per 30 seconds to avoid serializing bursts
    // of many SMS submissions behind one device-row UPDATE.
    const q = await pool.query(
      'SELECT id,name FROM sms_relay_devices WHERE token_hash=$1 AND revoked_at IS NULL LIMIT 1',
      [hash]
    );
    if (!q.rows[0]) return res.status(401).json({ error: 'Invalid or revoked SMS device' });
    req.smsDevice = q.rows[0];
    pool.query(
      'UPDATE sms_relay_devices SET last_seen_at=NOW() WHERE id=$1 AND (last_seen_at IS NULL OR last_seen_at < NOW()-INTERVAL \'30 seconds\')',
      [q.rows[0].id]
    ).catch(() => {});
    next();
  } catch (e) { next(e); }
}

// Pairing code is short-lived and single-use. The long-lived device token is
// returned once and stored by the Android app in encrypted local storage.
router.post('/pair', async (req, res, next) => {
  const code = String(req.body.code || '').trim();
  const name = String(req.body.device_name || 'Android SMS Manager').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 80);
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(code)) return res.status(400).json({ error: 'Invalid pairing code' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const hash = secretDigest(code);
    const q = await c.query(
      'SELECT id FROM sms_relay_pairing_codes WHERE code_hash=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>NOW() FOR UPDATE',
      [hash]
    );
    if (!q.rows[0]) { await c.query('ROLLBACK'); return res.status(401).json({ error: 'Pairing code expired or already used' }); }
    const token = crypto.randomBytes(32).toString('base64url');
    await c.query(
      'INSERT INTO sms_relay_devices(name,token_hash,created_by) SELECT $1,$2,created_by FROM sms_relay_pairing_codes WHERE id=$3',
      [name || 'Android SMS Manager', secretDigest(token), q.rows[0].id]
    );
    await c.query('UPDATE sms_relay_pairing_codes SET used_at=NOW() WHERE id=$1', [q.rows[0].id]);
    await c.query('COMMIT');
    res.status(201).json({ ok: true, device_token: token, message: 'Device paired. Save this token securely; it will not be shown again.' });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

// Admin creates a one-time pairing code. It is displayed only in this response.
router.post('/admin/pair-codes', auth, admin, async (req, res, next) => {
  try {
    const code = crypto.randomBytes(12).toString('base64url');
    const minutes = Math.max(2, Math.min(30, Number(req.body.expires_minutes) || 10));
    const q = await pool.query(
      'INSERT INTO sms_relay_pairing_codes(code_hash,created_by,expires_at) VALUES($1,$2,NOW()+($3 * INTERVAL \'1 minute\')) RETURNING id,expires_at',
      [secretDigest(code), req.user.id, minutes]
    );
    res.status(201).json({ ok: true, pairing_code: code, expires_at: q.rows[0].expires_at, expires_in_minutes: minutes });
  } catch (e) { next(e); }
});
router.get('/admin/devices', auth, admin, async (_req, res, next) => {
  try {
    const q = await pool.query('SELECT id,name,created_at,last_seen_at,revoked_at FROM sms_relay_devices ORDER BY created_at DESC LIMIT 100');
    res.json({ devices: q.rows });
  } catch (e) { next(e); }
});
router.post('/admin/devices/:id/revoke', auth, admin, async (req, res, next) => {
  try {
    const q = await pool.query('UPDATE sms_relay_devices SET revoked_at=NOW() WHERE id=$1 AND revoked_at IS NULL RETURNING id', [req.params.id]);
    if (!q.rows[0]) return res.status(404).json({ error: 'Active device not found' });
    res.json({ ok: true, revoked: true });
  } catch (e) { next(e); }
});
// One provider transaction ID can credit a wallet only once, even if a duplicate
// SMS is replayed through another method label or a different Add Balance request.
function transactionReferences(method, trxId) {
  const id = String(trxId || '').trim().toUpperCase();
  return ['MFS-TXN-' + id, 'MFS-NAGAD-' + id, 'MFS-BKASH-' + id];
}

function parseMoneySms(body) {
  const raw = String(body.raw_message || body.message || '').slice(0, 3000);
  const providerText = String(body.provider || body.payment_method || '').toLowerCase();
  // Provider name may be absent from the SMS body. Use the distinct official
  // incoming-credit templates as a fallback, after honoring an explicit provider.
  const method = /nagad/.test(providerText) || /\bnagad\b/i.test(raw) || (/money\s+received\s*\./i.test(raw) && /sender\s*:/i.test(raw) && /txnid\s*:/i.test(raw)) ? 'Nagad'
    : (/bkash/.test(providerText) || /\bbkash\b/i.test(raw) || (/you\s+have\s+received\s+Tk\s*[\d,]+(?:\.\d{1,2})?\s+from\s+01[3-9]\d{8}/i.test(raw) && /TrxID\s+/i.test(raw)) ? 'bKash' : '');
  if (!method) return null;

  // Recharge/order notices are not money received notices.
  if (/mobile\s+recharge\s+request\s+received|recharge\s+request/i.test(raw)) return null;
  if (!/(you have received|money received|cash\s*in\s*received)/i.test(raw)) return null;

  const amountMatch = raw.match(/(?:received\s+Tk|Amount\s*:\s*Tk|Cash\s*In\s*Received\.?\s*Amount\s*:\s*Tk)\s*([\d,]+(?:\.\d{1,2})?)/i);
  const trxMatch = raw.match(/(?:Trx\s*ID|Txn\s*ID|Transaction\s*ID)\s*[:：#=\-]?\s*([A-Z0-9][A-Z0-9_-]{3,39})/i);
  const payerMatch = raw.match(/(?:from|sender|uddokta)\s*[: ]?\s*(01[3-9]\d{8})/i);
  const payer = String(payerMatch?.[1] || body.payer_number || '').replace(/\D/g, '').slice(-11);
  const amount = Number(String(amountMatch?.[1] || '').replace(/,/g, ''));
  const trxId = String(trxMatch?.[1] || '').toUpperCase();
  if (!/^01[3-9]\d{8}$/.test(payer) || !Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !/^[A-Z0-9_-]{4,40}$/.test(trxId)) return null;
  // Preserve the provider SMS timestamp when the Android inbox is scanned later.
  // Accept genuine Inbox timestamps for up to 30 days so older payments can be reconciled.
  const now = Date.now();
  const suppliedAt = Number(body.received_at_ms);
  const receivedAt = Number.isFinite(suppliedAt) && suppliedAt >= now - 30 * 24 * 60 * 60 * 1000 && suppliedAt <= now + 120000
    ? Math.min(suppliedAt, now) : now;
  return { method, payer, amount: amount.toFixed(2), trxId, raw, receivedAt };
}

// Android SMS Manager -> server. A matching SMS inside the five-minute request
// window is credited atomically. Late matching SMS is held for admin review.
router.post('/verify', deviceAuth, async (req, res, next) => {
  const payment = parseMoneySms(req.body || {});
  if (!payment) return res.status(422).json({ ok: false, verified: false, status: 'REVIEW', error: 'Not a supported incoming-money SMS. Recharge requests are excluded.' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const prior = await c.query(
      'SELECT id,status,request_id,amount,sender_number,received_at FROM sms_bridge_events WHERE payment_method=$1 AND transaction_id=$2 FOR UPDATE',
      [payment.method, payment.trxId]
    );
    if (prior.rows[0]) {
      // A previously forwarded Inbox SMS may become eligible when the user
      // creates a matching Add Balance request later. Never re-credit a
      // completed TxID; only reconcile an uncredited event to an exact match.
      const event = prior.rows[0];
      await c.query(
        "UPDATE sms_bridge_events SET received_at=LEAST(received_at,to_timestamp($2::double precision / 1000.0)) WHERE id=$1 AND status IN ('received','unmatched','matched_pending_review')",
        [event.id, payment.receivedAt]
      );
      if (event.status !== 'credited' && Number(event.amount) === Number(payment.amount) &&
          String(event.sender_number || '') === payment.payer) {
        const match = await c.query(
          "SELECT id,user_id,requested_amount FROM add_balance_requests WHERE sender_number=$1 AND requested_amount=$2 AND status IN ('pending','expired') AND to_timestamp($3::double precision / 1000.0)<=expires_at AND created_at BETWEEN to_timestamp($3::double precision / 1000.0)-INTERVAL '30 days' AND NOW()+INTERVAL '1 minute' ORDER BY (status='pending' AND expires_at>NOW()) DESC, created_at DESC LIMIT 1 FOR UPDATE",
          [payment.payer, payment.amount, payment.receivedAt]
        );
        if (match.rows[0]) {
          const settingQ = await c.query("SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='autoDeposit' LIMIT 1");
          const setting = settingQ.rows[0];
          const enabled = !setting || (setting.enabled && setting.payload?.enabled !== false);
          const reference = transactionReferences(payment.method, payment.trxId)[0];
          const priorCredit = await c.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [transactionReferences(payment.method, payment.trxId)]);
          if (enabled && !priorCredit.rows[0]) {
            const wallet = await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance', [payment.amount, match.rows[0].user_id]);
            if (!wallet.rows[0]) throw new Error('Wallet not found for previously received SMS');
            await c.query(
              "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
              [match.rows[0].user_id, payment.amount, wallet.rows[0].balance, reference, payment.method + ' earlier Inbox SMS matched Add Balance', JSON.stringify({ smsBridgeEventId: event.id, transactionId: payment.trxId, senderNumber: payment.payer, automaticSmsMatch: true, previouslyForwarded: true, deviceId: req.smsDevice.id })]
            );
            await c.query(
              "UPDATE sms_bridge_events SET status='credited',request_id=$1,review_note='Previously forwarded SMS reconciled to a new exact sender and amount Add Balance request.' WHERE id=$2 AND status IN ('received','unmatched','matched_pending_review')",
              [match.rows[0].id, event.id]
            );
            await c.query(
              "UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3",
              [payment.amount, payment.trxId, match.rows[0].id]
            );
            await c.query('COMMIT');
            void notifyAdmin({ event: 'Earlier SMS automatically credited', amount: Number(payment.amount), message: payment.method + ' earlier Inbox SMS matched new Add Balance request. TxID: ' + payment.trxId }).catch(() => {});
            return res.status(201).json({ ok: true, duplicate: true, verified: true, matched: true, credited: true, status: 'SUCCESSFUL', transaction_id: payment.trxId, balance: Number(wallet.rows[0].balance), message: 'Previously received SMS matched and credited.' });
          }
        }
      }
      await c.query('COMMIT');
      return res.json({ ok: true, duplicate: true, credited: event.status === 'credited', status: event.status });
    }

    // Prefer a currently active five-minute request. If it has expired,
    // retain the late SMS for the admin queue instead of silently discarding it.
    // First look for an exact amount match. This prevents a newer request
    // with a different amount from hiding the correct active request.
    const exactMatch = await c.query(
      "SELECT id,user_id,status,created_at,expires_at,requested_amount,amount FROM add_balance_requests WHERE sender_number=$1 AND requested_amount=$2 AND status IN ('pending','expired') AND created_at BETWEEN to_timestamp($3::double precision / 1000.0)-INTERVAL '30 days' AND to_timestamp($3::double precision / 1000.0)+INTERVAL '30 days' ORDER BY (status='pending' AND expires_at>=NOW()) DESC, ABS(EXTRACT(EPOCH FROM (created_at-to_timestamp($3::double precision / 1000.0)))) ASC, created_at DESC LIMIT 1 FOR UPDATE",
      [payment.payer, payment.amount, payment.receivedAt]
    );
    const fallbackMatch = exactMatch.rows[0] ? null : await c.query(
      "SELECT id,user_id,status,created_at,expires_at,requested_amount,amount FROM add_balance_requests WHERE sender_number=$1 AND status IN ('pending','expired') AND created_at BETWEEN to_timestamp($3::double precision / 1000.0)-INTERVAL '30 days' AND to_timestamp($3::double precision / 1000.0)+INTERVAL '30 days' ORDER BY (status='pending' AND expires_at>=NOW()) DESC, ABS(EXTRACT(EPOCH FROM (created_at-to_timestamp($3::double precision / 1000.0)))) ASC, created_at DESC LIMIT 1 FOR UPDATE",
      [payment.payer, payment.receivedAt]
    );
    const request = exactMatch.rows[0] || fallbackMatch?.rows[0] || null;
    const amountMatches = Boolean(request && Number(request.requested_amount ?? request.amount) === Number(payment.amount));
    const autoDepositSetting = await c.query("SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='autoDeposit' LIMIT 1");
    const autoDepositRow = autoDepositSetting.rows[0];
    const autoDepositEnabled = !autoDepositRow || (autoDepositRow.enabled && autoDepositRow.payload?.enabled !== false);
    const paymentReceivedAt = payment.receivedAt;
    const requestCreatedAt = request ? new Date(request.created_at).getTime() : 0;
    const requestExpiresAt = request ? new Date(request.expires_at).getTime() : 0;
    // The paired phone can forward an Inbox SMS after the user has already
    // submitted the request. If the SMS was genuinely received before that
    // request, allow the same exact sender + method + amount match for up to
    // 30 days (the Add Balance creation route already reconciles this case).
    const earlierSmsMatchesNewRequest = Boolean(request && paymentReceivedAt < requestCreatedAt &&
      requestCreatedAt - paymentReceivedAt <= 30 * 24 * 60 * 60 * 1000 && requestExpiresAt >= Date.now());
    // A request may expire while the Android inbox scan or network queue is delayed.
    // Trust the original SMS receive timestamp, not the time the server finally sees it:
    // an SMS received before request creation (up to 30 days earlier), or during the
    // request's original five-minute lifetime, remains eligible after request expiry.
    const withinWindow = Boolean(autoDepositEnabled && request && amountMatches &&
      ['pending', 'expired'].includes(request.status) &&
      paymentReceivedAt <= requestExpiresAt);

    if (withinWindow) {
      const reference = transactionReferences(payment.method, payment.trxId)[0];
          const priorCredit = await c.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [transactionReferences(payment.method, payment.trxId)]);
      if (priorCredit.rows[0]) {
        await c.query('ROLLBACK');
        return res.status(409).json({ ok: false, duplicate: true, credited: false, status: 'DUPLICATE_TRANSACTION' });
      }
      const wallet = await c.query(
        'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
        [payment.amount, request.user_id]
      );
      if (!wallet.rows[0]) throw new Error('Wallet not found for matched Add Balance request');
      const event = await c.query(
        "INSERT INTO sms_bridge_events(payment_method,transaction_id,sender_number,amount,raw_message,status,request_id,received_at) VALUES($1,$2,$3,$4,$5,'credited',$6,to_timestamp($7::double precision / 1000.0)) RETURNING id",
        [payment.method, payment.trxId, payment.payer, payment.amount, payment.raw, request.id, payment.receivedAt]
      );
      await c.query(
        "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
        [request.user_id, payment.amount, wallet.rows[0].balance, reference, payment.method + ' SMS matched Add Balance (automatic)', JSON.stringify({ smsBridgeEventId: event.rows[0].id, transactionId: payment.trxId, senderNumber: payment.payer, automaticSmsMatch: true, deviceId: req.smsDevice.id })]
      );
      await c.query(
        "UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3",
        [payment.amount, payment.trxId, request.id]
      );
      await c.query(
        "INSERT INTO audit_logs(actor_user_id,action,target_user_id,details) VALUES(NULL,'sms_bridge_auto_credited',$1,$2::jsonb)",
        [request.user_id, JSON.stringify({ eventId: event.rows[0].id, requestId: request.id, paymentMethod: payment.method, transactionId: payment.trxId, senderNumber: payment.payer, amount: payment.amount })]
      );
      await c.query('COMMIT');
      void notifyAdmin({ event: 'Add Balance automatically credited', amount: Number(payment.amount), message: payment.method + ' SMS matched successfully. TxID: ' + payment.trxId + ', sender: ' + payment.payer + ', amount: Tk ' + Number(payment.amount).toFixed(2) }).catch(() => {});
      return res.status(201).json({
        ok: true, verified: true, credited: true, matched: true, status: 'SUCCESSFUL',
        event_id: event.rows[0].id, user_id: request.user_id,
        amount: Number(payment.amount), transaction_id: payment.trxId,
        balance: Number(wallet.rows[0].balance),
        message: 'Matching SMS received within the five-minute request window; wallet credited automatically.'
      });
    }

    const late = Boolean(request && (request.status === 'expired' || paymentReceivedAt > requestExpiresAt));
    const amountMismatch = Boolean(request && !amountMatches);
    if (late && request.status === 'pending') {
      await c.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE id=$1 AND status='pending'", [request.id]);
    }
    const automaticCreditDisabled = Boolean(!autoDepositEnabled && request && amountMatches && request.status === 'pending' && new Date(request.expires_at).getTime() >= Date.now());
    const eventStatus = (late || amountMismatch || automaticCreditDisabled) ? 'matched_pending_review' : 'unmatched';
    const inserted = await c.query(
      "INSERT INTO sms_bridge_events(payment_method,transaction_id,sender_number,amount,raw_message,status,request_id,review_note,received_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9::double precision / 1000.0)) RETURNING id",
      [payment.method, payment.trxId, payment.payer, payment.amount, payment.raw, eventStatus, request?.id || null, amountMismatch ? ('Amount mismatch: requested Tk ' + Number(request.requested_amount ?? request.amount).toFixed(2) + ', SMS Tk ' + Number(payment.amount).toFixed(2)) : null, payment.receivedAt]
    );
    await c.query('COMMIT');
    void notifyAdmin({ event: 'Add Balance SMS needs review', amount: Number(payment.amount), message: payment.method + ' SMS needs review. TxID: ' + payment.trxId + ', sender: ' + payment.payer + ', amount: Tk ' + Number(payment.amount).toFixed(2) + ', status: ' + eventStatus }).catch(() => {});
    return res.status(201).json({
      ok: true, verified: false, credited: false, matched: Boolean(request),
      status: (late || amountMismatch) ? 'PENDING_ADMIN_REVIEW' : 'UNMATCHED',
      event_id: inserted.rows[0].id, user_id: request?.user_id || null,
      amount: Number(payment.amount), transaction_id: payment.trxId,
      message: amountMismatch
        ? 'The SMS amount does not match the requested amount. No automatic credit was made; sent to admin review.'
        : late
          ? 'Payment SMS arrived after the five-minute window and was sent to the admin review queue.'
          : automaticCreditDisabled
            ? 'Automatic credit is disabled by Admin. The matched payment is waiting for manual verification.'
            : 'No matching Add Balance request was found. No wallet credit was made.'
    });
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    // Log only structured database diagnostics; never log the raw SMS or device token.
    console.error('[sms-bridge] verify transaction failed', {
      code: e.code || null,
      constraint: e.constraint || null,
      table: e.table || null,
      column: e.column || null,
      message: String(e.message || 'Unknown error').slice(0, 300)
    });
    if (e.code === '23505') return res.json({ ok: true, duplicate: true, credited: false });
    next(e);
  } finally { c.release(); }
});

// Recent Mini App Add Balance submissions visible to the paired SMS device.
router.get('/requests/list', deviceAuth, async (_req, res, next) => {
  try {
    const q = await pool.query(
      "SELECT id,payment_method,sender_number,requested_amount,status,created_at,expires_at,transaction_id,amount FROM add_balance_requests WHERE created_at>=NOW()-INTERVAL '30 days' ORDER BY created_at DESC LIMIT 100"
    );
    res.json({ ok: true, requests: q.rows });
  } catch (e) { next(e); }
});

// Device-safe count and recent status; no user personal data is exposed.
router.get('/requests/count', deviceAuth, async (_req, res, next) => {
  try {
    const [requests, events] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS count FROM add_balance_requests WHERE status='pending' AND expires_at>NOW()"),
      pool.query("SELECT COUNT(*)::int AS count FROM sms_bridge_events WHERE status='matched_pending_review'")
    ]);
    res.json({ ok: true, active_requests: requests.rows[0].count, awaiting_verification: events.rows[0].count });
  } catch (e) { next(e); }
});
router.get('/history', deviceAuth, async (_req, res, next) => {
  try {
    const q = await pool.query(
      "SELECT e.id,e.payment_method,e.transaction_id,e.sender_number,e.amount,e.status,e.received_at,e.request_id,r.user_id,u.name AS user_name,u.identifier AS user_identifier FROM sms_bridge_events e LEFT JOIN add_balance_requests r ON r.id=e.request_id LEFT JOIN users u ON u.id=r.user_id ORDER BY e.received_at DESC LIMIT 100"
    );
    res.json({ ok: true, events: q.rows });
  } catch (e) { next(e); }
});

// Admin review list.
router.get('/admin/requests', auth, admin, async (_req, res, next) => {
  try {
    const q = await pool.query(
      "SELECT r.id,r.payment_method,r.sender_number,r.requested_amount,r.amount,r.status,r.created_at,r.expires_at,r.transaction_id,r.credited_at,u.id AS user_id,u.name AS user_name,u.identifier AS user_identifier FROM add_balance_requests r JOIN users u ON u.id=r.user_id WHERE r.created_at>=NOW()-INTERVAL '24 hours' ORDER BY r.created_at DESC LIMIT 100"
    );
    res.json({ requests: q.rows });
  } catch (e) { next(e); }
});

router.get('/admin/events', auth, admin, async (_req, res, next) => {
  try {
    const q = await pool.query(
      "SELECT e.id,e.payment_method,e.transaction_id,e.sender_number,e.amount,e.status,e.review_note,e.received_at,e.request_id,r.requested_amount,u.id AS user_id,u.name AS user_name,u.identifier AS user_identifier FROM sms_bridge_events e LEFT JOIN add_balance_requests r ON r.id=e.request_id LEFT JOIN users u ON u.id=r.user_id ORDER BY e.received_at DESC LIMIT 300"
    );
    res.json({ events: q.rows });
  } catch (e) { next(e); }
});

// Manual approval only after the admin independently checks the provider's merchant statement/app.
router.post('/admin/events/:id/approve', auth, admin, async (req, res, next) => {
  const note = String(req.body.note || '').trim().slice(0, 500);
  if (req.body.verified !== true || note.length < 5) {
    return res.status(400).json({ error: 'Independent provider verification and a review note are required.' });
  }
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const q = await c.query('SELECT * FROM sms_bridge_events WHERE id=$1 FOR UPDATE', [req.params.id]);
    const event = q.rows[0];
    if (!event || event.status !== 'matched_pending_review' || !event.request_id) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'No matched event awaiting review.' });
    }
    const rq = await c.query("SELECT * FROM add_balance_requests WHERE id=$1 FOR UPDATE", [event.request_id]);
    const request = rq.rows[0];
    if (!request || !['pending','expired'].includes(request.status) || request.sender_number !== event.sender_number || new Date(request.created_at) > new Date(event.received_at)) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'The original payment request is no longer eligible.' });
    }
    const reference = transactionReferences(event.payment_method, event.transaction_id)[0];
    const duplicate = await c.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [transactionReferences(event.payment_method, event.transaction_id)]);
    if (duplicate.rows[0]) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'This provider transaction reference was already credited.' });
    }
    const w = await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance', [event.amount, request.user_id]);
    if (!w.rows[0]) throw new Error('Wallet not found');
    await c.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
      [request.user_id, event.amount, w.rows[0].balance, reference, event.payment_method + ' manually verified Add Balance', JSON.stringify({ smsBridgeEventId: event.id, transactionId: event.transaction_id, senderNumber: event.sender_number, adminId: req.user.id, verificationNote: note })]
    );
    await c.query("UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3", [event.amount, event.transaction_id, request.id]);
    await c.query("UPDATE sms_bridge_events SET status='credited',reviewed_by=$1,review_note=$2,reviewed_at=NOW() WHERE id=$3", [req.user.id, note, event.id]);
    await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'sms_bridge_payment_approved',$2,$3,$4)", [req.user.id, request.user_id, JSON.stringify({ eventId: event.id, transactionId: event.transaction_id, amount: event.amount, note }), req.ip]);
    await c.query('COMMIT');
    res.json({ ok: true, credited: true, status: 'successful', balance: w.rows[0].balance });
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { c.release(); }
});

router.post('/admin/events/:id/reject', auth, admin, async (req, res, next) => {
  const note = String(req.body.note || '').trim().slice(0, 500);
  if (note.length < 3) return res.status(400).json({ error: 'A rejection note is required.' });
  try {
    const q = await pool.query("UPDATE sms_bridge_events SET status='rejected',reviewed_by=$1,review_note=$2,reviewed_at=NOW() WHERE id=$3 AND status IN ('matched_pending_review','unmatched') RETURNING id", [req.user.id, note, req.params.id]);
    if (!q.rows[0]) return res.status(409).json({ error: 'Event cannot be rejected in its current state.' });
    res.json({ ok: true, status: 'rejected' });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.transactionReferences = transactionReferences;
module.exports.parseMoneySms = parseMoneySms;
