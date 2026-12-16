const crypto = require('node:crypto');
const router = require('express').Router();
const { pool } = require('../db');
const { getEnv } = require('../runtime');
const { notifyAdmin } = require('../services/notifications');


function secureEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizePhone(value) {
  return String(value || '').replace(/[^0-9]/g, '').slice(-11);
}

function validPhone(value) {
  return /^01[3-9]\d{8}$/.test(value);
}

function normalizeMethod(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'bkash') return 'bKash';
  if (raw === 'nagad') return 'Nagad';
  return '';
}

function parseHeaderDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return new Date();
  if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000);
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw));
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function transactionReferences(trxId) {
  const id = String(trxId || '').trim().toUpperCase();
  return ['MFS-TXN-' + id, 'MFS-NAGAD-' + id, 'MFS-BKASH-' + id];
}

function sendResponse(res, httpStatus, { ok, status, trxid = '', details = 'Powered By nBOT TECH', ...rest }) {
  res.set('status', String(status || 'error'));
  res.set('trxid', String(trxid || ''));
  return res.status(httpStatus).json({
    ok,
    status,
    trxid,
    details,
    ...rest
  });
}

router.post('/', async (req, res, next) => {
  const rawTrx = String(req.get('x-trx') || '').trim().toUpperCase();
  const suppliedApiKey = String(req.get('x-api') || '').trim();
const DEFAULT_API_KEY = 'nBOTxSmsxApi';

  const expectedApiKey = String(getEnv('NBOTX_SMS_API_KEY') || DEFAULT_API_KEY).trim();

  if (!suppliedApiKey || !secureEqual(suppliedApiKey, expectedApiKey)) {
    return sendResponse(res, 401, {
      ok: false,
      status: 'unauthorized',
      trxid: rawTrx,
      error: 'Invalid X-API key.'
    });
  }

  if (!/^[A-Z0-9_-]{4,40}$/.test(rawTrx)) {
    return sendResponse(res, 400, {
      ok: false,
      status: 'invalid',
      trxid: rawTrx,
      error: 'Invalid or missing X-TRX header.'
    });
  }

  const method = normalizeMethod(req.get('x-method'));
  if (!method) {
    return sendResponse(res, 400, {
      ok: false,
      status: 'invalid',
      trxid: rawTrx,
      error: 'Invalid or missing X-METHOD header (expected bKash or Nagad).'
    });
  }

  const amountNum = Number(String(req.get('x-amount') || '').replace(/,/g, '').trim());
  if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > 1000000) {
    return sendResponse(res, 400, {
      ok: false,
      status: 'invalid',
      trxid: rawTrx,
      error: 'Invalid or missing X-AMOUNT header.'
    });
  }
  const amountFormatted = amountNum.toFixed(2);

  const sender = normalizePhone(req.get('x-sender'));
  if (!validPhone(sender)) {
    return sendResponse(res, 400, {
      ok: false,
      status: 'invalid',
      trxid: rawTrx,
      error: 'Invalid or missing X-SENDER header (expected 11-digit BD mobile number).'
    });
  }

  const rawDate = String(req.get('x-date') || '').trim();
  const receivedAt = parseHeaderDate(rawDate);
  const receivedAtMs = receivedAt.getTime();
  const rawMessage = `nBOTxSMS | Method: ${method} | Sender: ${sender} | Amount: ${amountFormatted} | TrxID: ${rawTrx} | Date: ${rawDate || receivedAt.toISOString()}`;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT id, status, amount, sender_number FROM sms_bridge_events WHERE payment_method=$1 AND transaction_id=$2 FOR UPDATE',
      [method, rawTrx]
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return sendResponse(res, 200, {
        ok: true,
        duplicate: true,
        status: 'duplicate',
        trxid: rawTrx,
        data: {
          method,
          sender: existing.rows[0].sender_number,
          amount: Number(existing.rows[0].amount),
          event_status: existing.rows[0].status
        }
      });
    }

    const matchQ = await client.query(
      "SELECT id, user_id, status, created_at, expires_at, requested_amount, amount FROM add_balance_requests WHERE sender_number=$1 AND requested_amount=$2 AND status IN ('pending','expired') AND created_at BETWEEN to_timestamp($3::double precision / 1000.0)-INTERVAL '30 days' AND to_timestamp($3::double precision / 1000.0)+INTERVAL '30 days' ORDER BY (status='pending' AND expires_at>=NOW()) DESC, ABS(EXTRACT(EPOCH FROM (created_at-to_timestamp($3::double precision / 1000.0)))) ASC, created_at DESC LIMIT 1 FOR UPDATE",
      [sender, amountFormatted, receivedAtMs]
    );
    const matchedRequest = matchQ.rows[0] || null;
    const autoSettingQ = await client.query(
      "SELECT enabled, payload FROM admin_content WHERE kind='features' AND content_key='autoDeposit' LIMIT 1"
    );
    const autoSetting = autoSettingQ.rows[0];
    const autoDepositEnabled = !autoSetting || (autoSetting.enabled && autoSetting.payload?.enabled !== false);
    const requestExpiresAt = matchedRequest ? new Date(matchedRequest.expires_at).getTime() : 0;
    const withinWindow = Boolean(
      autoDepositEnabled &&
      matchedRequest &&
      ['pending', 'expired'].includes(matchedRequest.status) &&
      receivedAtMs <= requestExpiresAt
    );

    if (withinWindow) {
      const refs = transactionReferences(rawTrx);
      const priorCredit = await client.query(
        'SELECT id FROM wallet_transactions WHERE reference = ANY($1::text[]) LIMIT 1',
        [refs]
      );
      if (priorCredit.rows[0]) {
        await client.query('COMMIT');
        return sendResponse(res, 200, {
          ok: true,
          duplicate: true,
          status: 'duplicate',
          trxid: rawTrx
        });
      }

      const wallet = await client.query(
        'UPDATE wallets SET balance=balance+$1, updated_at=NOW() WHERE user_id=$2 RETURNING balance',
        [amountFormatted, matchedRequest.user_id]
      );
      if (!wallet.rows[0]) throw new Error('Wallet not found for matched Add Balance request');

      const event = await client.query(
        "INSERT INTO sms_bridge_events(payment_method,transaction_id,sender_number,amount,raw_message,status,request_id,received_at) VALUES($1,$2,$3,$4,$5,'credited',$6,to_timestamp($7::double precision / 1000.0)) RETURNING id",
        [method, rawTrx, sender, amountFormatted, rawMessage, matchedRequest.id, receivedAtMs]
      );
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6::jsonb)",
        [
          matchedRequest.user_id,
          amountFormatted,
          wallet.rows[0].balance,
          refs[0],
          method + ' nBOTxSMS matched Add Balance (automatic)',
          JSON.stringify({
            smsBridgeEventId: event.rows[0].id,
            transactionId: rawTrx,
            senderNumber: sender,
            source: 'nbotxsmsdata',
            automaticSmsMatch: true
          })
        ]
      );
      await client.query(
        "UPDATE add_balance_requests SET status='successful', amount=$1, transaction_id=$2, credited_at=NOW(), updated_at=NOW() WHERE id=$3",
        [amountFormatted, rawTrx, matchedRequest.id]
      );
      await client.query(
        "INSERT INTO audit_logs(actor_user_id,action,target_user_id,details) VALUES(NULL,'nbotxsmsdata_auto_credited',$1,$2::jsonb)",
        [
          matchedRequest.user_id,
          JSON.stringify({
            eventId: event.rows[0].id,
            requestId: matchedRequest.id,
            paymentMethod: method,
            transactionId: rawTrx,
            senderNumber: sender,
            amount: amountFormatted
          })
        ]
      );

      await client.query('COMMIT');
      void notifyAdmin({
        event: 'nBOTxSMS Add Balance automatically credited',
        amount: Number(amountFormatted),
        message: `${method} nBOTxSMS matched. TxID: ${rawTrx}, sender: ${sender}, amount: Tk ${amountFormatted}`
      }).catch(() => {});

      return sendResponse(res, 201, {
        ok: true,
        status: 'success',
        trxid: rawTrx,
        credited: true,
        data: {
          event_id: event.rows[0].id,
          method,
          sender,
          amount: Number(amountFormatted),
          date: receivedAt.toISOString(),
          balance: Number(wallet.rows[0].balance)
        }
      });
    }

    const inserted = await client.query(
      "INSERT INTO sms_bridge_events(payment_method,transaction_id,sender_number,amount,raw_message,status,request_id,received_at) VALUES($1,$2,$3,$4,$5,'unmatched',NULL,to_timestamp($6::double precision / 1000.0)) RETURNING id",
      [method, rawTrx, sender, amountFormatted, rawMessage, receivedAtMs]
    );
    await client.query(
      "INSERT INTO audit_logs(actor_user_id,action,target_user_id,details) VALUES(NULL,'nbotxsmsdata_recorded',NULL,$1::jsonb)",
      [
        JSON.stringify({
          eventId: inserted.rows[0].id,
          paymentMethod: method,
          transactionId: rawTrx,
          senderNumber: sender,
          amount: amountFormatted,
          date: receivedAt.toISOString()
        })
      ]
    );

    await client.query('COMMIT');
    return sendResponse(res, 201, {
      ok: true,
      status: 'success',
      trxid: rawTrx,
      credited: false,
      data: {
        event_id: inserted.rows[0].id,
        method,
        sender,
        amount: Number(amountFormatted),
        date: receivedAt.toISOString()
      }
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
