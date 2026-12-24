const router = require('express').Router();
const { pool } = require('../db');
const { auth } = require('../middleware/auth');
const { notifyAdmin } = require('../services/notifications');

function transactionReferences(method, trxId) {
  const id = String(trxId || '').trim().toUpperCase();
  return ['MFS-TXN-' + id, 'MFS-NAGAD-' + id, 'MFS-BKASH-' + id];
}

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
  // Small-value Add Balance requests are supported; keep the same minimum in
  // the API and Mini App so a Tk 5 test request is not silently rejected.
  const minDeposit = 5;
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
    await client.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE user_id=$1 AND status='pending' AND expires_at<=NOW()", [req.user.id]);
    await client.query("UPDATE add_balance_requests SET status='expired',updated_at=NOW() WHERE sender_number=$1 AND status='pending' AND expires_at<=NOW()", [sender]);

    // Only an actually pending request holds the five-minute window.
    // Once payment is successful, the next Add Balance request can start immediately.
    const userWindow = await client.query(
      "SELECT id,user_id,payment_method,sender_number,status,requested_amount,created_at,expires_at FROM add_balance_requests WHERE user_id=$1 AND status='pending' AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [req.user.id]
    );
    if (userWindow.rows[0]) {
      const active = userWindow.rows[0];
      if (active.status === 'pending' && active.sender_number === sender && Number(active.requested_amount) === Number(requestedAmount)) {
        // A request may be retried while its five-minute window is still active.
        // Do not return "reused" before checking for a payment SMS that was
        // already received and stored by the paired phone.
        const earlier = await client.query(
          "SELECT e.id,e.payment_method,e.transaction_id,e.sender_number,e.amount,e.status,e.request_id,e.received_at FROM sms_bridge_events e LEFT JOIN add_balance_requests oldr ON oldr.id=e.request_id WHERE e.sender_number=$1 AND e.amount=$2 AND e.received_at>=NOW()-INTERVAL '30 days' AND e.received_at<=$3 AND e.status IN ('unmatched','received','matched_pending_review') AND (e.request_id IS NULL OR oldr.user_id=$4) AND (oldr.id IS NULL OR oldr.created_at < $3) ORDER BY e.received_at DESC LIMIT 1 FOR UPDATE OF e",
          [sender, requestedAmount, active.created_at, req.user.id]
        );
        if (earlier.rows[0]) {
          const event = earlier.rows[0];
          const feature = await client.query("SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='autoDeposit' LIMIT 1");
          const featureRow = feature.rows[0];
          const autoEnabled = !featureRow || (featureRow.enabled && featureRow.payload?.enabled !== false);
          const reference = transactionReferences(event.payment_method, event.transaction_id)[0];
          const priorCredit = await client.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [transactionReferences(event.payment_method, event.transaction_id)]);
          if (autoEnabled && !priorCredit.rows[0]) {
            const wallet = await client.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance', [event.amount, req.user.id]);
            if (!wallet.rows[0]) throw new Error('Wallet not found for previously received SMS');
            await client.query(
              "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
              [req.user.id, event.amount, wallet.rows[0].balance, reference, method + ' earlier SMS matched active Add Balance request', JSON.stringify({ smsBridgeEventId: event.id, transactionId: event.transaction_id, senderNumber: sender, automaticSmsMatch: true, reusedRequest: true })]
            );
            await client.query("UPDATE sms_bridge_events SET status='credited',request_id=$1,review_note='Previously stored SMS matched the active Add Balance request.' WHERE id=$2 AND status IN ('unmatched','received','matched_pending_review')", [active.id, event.id]);
            await client.query("UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3", [event.amount, event.transaction_id, active.id]);
            active.status = 'successful';
            active.amount = event.amount;
            active.transaction_id = event.transaction_id;
            await client.query('COMMIT');
            void notifyAdmin({ event: 'Earlier Add Balance SMS automatically credited', amount: Number(event.amount), message: method + ' stored SMS matched active request. TxID: ' + event.transaction_id }).catch(() => {});
            return res.json({ ok: true, reused: true, request: active, payment: { status: 'SUCCESSFUL', amount: Number(event.amount), transaction_id: event.transaction_id, balance: Number(wallet.rows[0].balance) } });
          }
          if (!autoEnabled && !priorCredit.rows[0]) {
            await client.query("UPDATE sms_bridge_events SET status='matched_pending_review',request_id=$1,review_note='Earlier SMS matched active request; automatic deposit is disabled.' WHERE id=$2 AND status IN ('unmatched','received','matched_pending_review')", [active.id, event.id]);
          }
        }
        await client.query('COMMIT');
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

    const inserted = await client.query(
      "INSERT INTO add_balance_requests(user_id,payment_method,sender_number,requested_amount,status,expires_at) VALUES($1,$2,$3,$4,'pending',NOW()+INTERVAL '5 minutes') RETURNING id,payment_method,sender_number,requested_amount,status,created_at,expires_at",
      [req.user.id, method, sender, requestedAmount]
    );
    const request = inserted.rows[0];

    // A payment may arrive before the customer opens Add Balance. In that case
    // /sms-bridge/verify stores the real incoming SMS as unmatched. Reconcile
    // one exact, unused event from the previous 30 days when this request is
    // created. Locking the event plus the unique provider TxID prevents races
    // and double credits.
    const oldPayment = await client.query(
      "SELECT e.id,e.payment_method,e.transaction_id,e.sender_number,e.amount,e.status,e.request_id,e.received_at,oldr.status AS previous_request_status FROM sms_bridge_events e LEFT JOIN add_balance_requests oldr ON oldr.id=e.request_id WHERE e.sender_number=$1 AND e.amount=$2 AND e.received_at>=NOW()-INTERVAL '30 days' AND e.received_at<=$3 AND e.status IN ('unmatched','received','matched_pending_review') AND (e.request_id IS NULL OR oldr.user_id=$4) AND (oldr.id IS NULL OR oldr.created_at < $3) ORDER BY e.received_at DESC LIMIT 1 FOR UPDATE OF e",
      [sender, requestedAmount, request.created_at, req.user.id]
    );
    let reconciliation = null;
    if (oldPayment.rows[0]) {
      const event = oldPayment.rows[0];
      const autoDepositSetting = await client.query(
        "SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='autoDeposit' LIMIT 1"
      );
      const setting = autoDepositSetting.rows[0];
      const autoDepositEnabled = !setting || (setting.enabled && setting.payload?.enabled !== false);
      if (autoDepositEnabled) {
        const reference = transactionReferences(event.payment_method, event.transaction_id)[0];
          const priorCredit = await client.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [transactionReferences(event.payment_method, event.transaction_id)]);
        if (!priorCredit.rows[0]) {
          const wallet = await client.query(
            'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
            [event.amount, req.user.id]
          );
          if (!wallet.rows[0]) throw new Error('Wallet not found for matched earlier SMS payment');
          await client.query(
            "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
            [req.user.id, event.amount, wallet.rows[0].balance, reference, method + ' earlier SMS matched Add Balance request', JSON.stringify({ smsBridgeEventId: event.id, transactionId: event.transaction_id, senderNumber: sender, automaticSmsMatch: true, paymentArrivedBeforeRequest: true })]
          );
          await client.query(
            "UPDATE sms_bridge_events SET status='credited',request_id=$1,review_note='Exact sender and amount matched a new Add Balance request; earlier payment SMS reconciled.' WHERE id=$2 AND status IN ('unmatched','received','matched_pending_review')",
            [request.id, event.id]
          );
          await client.query(
            "UPDATE add_balance_requests SET status='successful',amount=$1,transaction_id=$2,credited_at=NOW(),updated_at=NOW() WHERE id=$3",
            [event.amount, event.transaction_id, request.id]
          );
          request.status = 'successful';
          request.amount = event.amount;
          request.transaction_id = event.transaction_id;
          request.credited_at = new Date().toISOString();
          reconciliation = { status: 'SUCCESSFUL', amount: Number(event.amount), transaction_id: event.transaction_id, balance: Number(wallet.rows[0].balance) };
        } else {
          // Never attach a transaction that has already been credited elsewhere.
          await client.query(
            "UPDATE sms_bridge_events SET review_note='Transaction reference already exists; automatic credit blocked.' WHERE id=$1",
            [event.id]
          );
        }
      } else {
        await client.query(
          "UPDATE sms_bridge_events SET status='matched_pending_review',request_id=$1,review_note='Earlier SMS matched exact sender and amount; automatic deposit is disabled or needs admin verification.' WHERE id=$2 AND status IN ('unmatched','received','matched_pending_review')",
          [request.id, event.id]
        );
        reconciliation = { status: 'PENDING_ADMIN_REVIEW', amount: Number(event.amount), transaction_id: event.transaction_id };
      }
    }
    await client.query('COMMIT');
    if (reconciliation?.status === 'SUCCESSFUL') {
      void notifyAdmin({ event: 'Earlier Add Balance payment automatically credited', amount: reconciliation.amount, message: method + ' earlier SMS matched exact sender ' + sender + ', amount Tk ' + reconciliation.amount.toFixed(2) + ', TxID ' + reconciliation.transaction_id }).catch(() => {});
      return res.status(201).json({ ok: true, request, payment: reconciliation, message: 'আগে পাওয়া SMS-এর নম্বর, Amount ও Transaction ID মিলে যাওয়ায় ব্যালেন্স যোগ হয়েছে।' });
    }
    if (reconciliation?.status === 'PENDING_ADMIN_REVIEW') {
      void notifyAdmin({ event: 'Earlier Add Balance payment needs review', amount: reconciliation.amount, message: method + ' earlier SMS exact-matched sender ' + sender + ' and amount Tk ' + reconciliation.amount.toFixed(2) + ', TxID ' + reconciliation.transaction_id + '. Automatic deposit is disabled.' }).catch(() => {});
      return res.status(201).json({ ok: true, request, payment: reconciliation, message: 'আগের SMS পাওয়া গেছে; Admin Review-এর জন্য অপেক্ষমাণ।' });
    }
    void notifyAdmin({ event: 'New Add Balance request', amount: Number(requestedAmount), message: method + ' Add Balance request from ' + sender + ' for Tk ' + requestedAmount.toFixed(2) + '. Request ID: ' + request.id }).catch(() => {});
    return res.status(201).json({ ok: true, request, message: 'Request তৈরি হয়েছে। পেমেন্ট SMS এলে নম্বর, Amount ও Transaction ID মিলিয়ে দেখা হবে।' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ ok: false, duplicate: true, credited: false, status: 'DUPLICATE_TRANSACTION', message: 'এই Transaction ID আগে ব্যবহার হয়েছে; দ্বিতীয়বার ব্যালেন্স যোগ করা যাবে না।' });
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


// Verify and credit an unmatched payment event directly by TrxID.
router.post('/verify-trx', auth, async (req, res, next) => {
  const trxId = String(req.body?.trxid || req.body?.trx_id || req.body?.transaction_id || '').trim().toUpperCase();
  const methodRaw = String(req.body?.payment_method || req.body?.method || '').trim().toLowerCase();
  const method = methodRaw === 'bkash' ? 'bKash' : (methodRaw === 'nagad' ? 'Nagad' : '');
  if (!/^[A-Z0-9_-]{4,40}$/.test(trxId)) {
    return res.status(400).json({ ok: false, verified: false, error: 'Enter a valid Transaction ID.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['trx:' + trxId]);

    const eventQ = method
      ? await client.query(
          'SELECT id, payment_method, transaction_id, sender_number, amount, status, request_id FROM sms_bridge_events WHERE transaction_id=$1 AND payment_method=$2 FOR UPDATE',
          [trxId, method]
        )
      : await client.query(
          'SELECT id, payment_method, transaction_id, sender_number, amount, status, request_id FROM sms_bridge_events WHERE transaction_id=$1 ORDER BY received_at DESC LIMIT 1 FOR UPDATE',
          [trxId]
        );

    const event = eventQ.rows[0];
    if (!event) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, verified: false, error: 'Transaction ID not found.' });
    }
    if (event.status === 'credited') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, verified: false, error: 'This Transaction ID has already been credited.' });
    }
    if (event.status === 'rejected') {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, verified: false, error: 'This Transaction ID was rejected.' });
    }

    const refs = transactionReferences(event.payment_method, event.transaction_id);
    const priorCredit = await client.query('SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1', [refs]);
    if (priorCredit.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, verified: false, error: 'This Transaction ID has already been credited.' });
    }

    const wallet = await client.query(
      'UPDATE wallets SET balance=balance+$1, updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [event.amount, req.user.id]
    );
    if (!wallet.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, verified: false, error: 'Wallet not found.' });
    }

    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
      [
        req.user.id,
        event.amount,
        wallet.rows[0].balance,
        refs[0],
        event.payment_method + ' TrxID deposit verified',
        JSON.stringify({
          smsBridgeEventId: event.id,
          transactionId: event.transaction_id,
          senderNumber: event.sender_number,
          verifiedByTrxId: true
        })
      ]
    );
    await client.query(
      "UPDATE sms_bridge_events SET status='credited', review_note='Verified by user via TrxID deposit check.' WHERE id=$1",
      [event.id]
    );
    if (event.request_id) {
      await client.query(
        "UPDATE add_balance_requests SET status='successful', amount=$1, transaction_id=$2, credited_at=NOW(), updated_at=NOW() WHERE id=$3 AND user_id=$4 AND status IN ('pending','expired')",
        [event.amount, event.transaction_id, event.request_id, req.user.id]
      );
    }
    await client.query(
      "INSERT INTO audit_logs(actor_user_id,action,target_user_id,details) VALUES($1,'deposit_trx_verified',$1,$2::jsonb)",
      [
        req.user.id,
        JSON.stringify({
          eventId: event.id,
          paymentMethod: event.payment_method,
          transactionId: event.transaction_id,
          senderNumber: event.sender_number,
          amount: event.amount
        })
      ]
    );

    await client.query('COMMIT');
    void notifyAdmin({
      event: 'Deposit verified by TrxID',
      amount: Number(event.amount),
      message: `${event.payment_method} TrxID ${event.transaction_id} verified and credited Tk ${Number(event.amount).toFixed(2)}.`
    }).catch(() => {});

    return res.json({
      ok: true,
      verified: true,
      status: 'SUCCESSFUL',
      trxid: event.transaction_id,
      method: event.payment_method,
      amount: Number(event.amount),
      balance: Number(wallet.rows[0].balance),
      details: 'Powered By nBOT TECH'
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
