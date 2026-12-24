const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('../db');
const { auth, admin } = require('../middleware/auth');
const { money, ref } = require('../utils');
const { getEnv } = require('../runtime');
const servcul = require('../services/servcul');

// Cloudflare Workers cannot start timer-based limiters at module/global scope.
// Keep per-isolate request windows in memory and prune expired entries during traffic.
function createRateLimiter(limit, windowMs, keySelector) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    // Money/player limits are per authenticated Mini App account, not shared IP.
    // Many legitimate users can access the app behind the same carrier/NAT IP.
    const key = String((typeof keySelector === 'function' && keySelector(req)) || req.ip || req.headers['cf-connecting-ip'] || 'unknown');
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) bucket = { startedAt: now, count: 0 };
    bucket.count += 1;
    buckets.set(key, bucket);

    if (buckets.size > 2000) {
      for (const [entryKey, entry] of buckets) {
        if (now - entry.startedAt >= windowMs) buckets.delete(entryKey);
      }
    }

    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - bucket.startedAt)) / 1000));
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many requests. Try again later.' });
    }
    return next();
  };
}

const playerLimit = createRateLimiter(20, 60000, req => req.user && req.user.id);
const operationLimit = createRateLimiter(8, 60000, req => req.user && req.user.id);
// Legacy MobCash cleanId accepted numeric Servcul player IDs only (1–20 digits).
const playerSchema = z.string().trim().regex(/^\d{1,20}$/);
const keyFrom = req => String(req.headers['idempotency-key'] || '').trim();
const validKey = key => key.length >= 8 && key.length <= 100;


router.use(auth);

router.post('/player', playerLimit, async (req, res, next) => {
  try {
    const playerId = playerSchema.parse(req.body.playerId);
    const profile = await servcul.player(playerId);
    if (String(profile.userId) !== playerId) {
      return res.status(400).json({ error: 'Servcul player verification failed' });
    }
    // Match the legacy Mini App: do not link a player unless Servcul returns a name.
    if (!String(profile.name || '').trim()) {
      return res.status(502).json({ error: 'Servcul player response did not contain a player name' });
    }
    const saved = await pool.query(
      'UPDATE users SET servcul_user_id=$1, servcul_player_name=$2, updated_at=NOW() WHERE id=$3 RETURNING servcul_user_id,servcul_player_name',
      [playerId, String(profile.name || '').slice(0, 160), req.user.id]
    );
    res.json({ ok: true, player: { playerId: saved.rows[0].servcul_user_id, playerName: saved.rows[0].servcul_player_name } });
  } catch (error) { next(error); }
});

// Mini App wallet -> 1xBet/Servcul player. Funds are reserved before calling the provider.
router.post('/deposit', operationLimit, async (req, res, next) => {
  let client;
  let operation;
  let amount;
  let playerId;
  const key = keyFrom(req);
  try {
    client = await pool.connect();
    amount = money(req.body.amount);
    if (Number(amount) > 100000000) {
      client.release();
      return res.status(400).json({ error: 'Deposit amount exceeds the legacy MobCash API limit.' });
    }
    playerId = playerSchema.parse(req.body.playerId);
    if (!validKey(key)) { client.release(); return res.status(400).json({ error: 'A unique Idempotency-Key (8–100 chars) is required' }); }
    if (String(req.user.servcul_user_id || '') !== playerId) {
      client.release(); return res.status(400).json({ error: 'Verify and link this Servcul player ID first' });
    }

    // Return an existing idempotent operation before starting a new provider request.
    // A retry must resolve to its original result, not create a second deposit.
    const existing = await client.query(
      "SELECT id,amount,status,provider_response,created_at FROM servcul_operations WHERE user_id=$1 AND operation='deposit' AND idempotency_key=$2",
      [req.user.id, key]
    );
    if (existing.rows[0]) {
      const prior = existing.rows[0];
      const currentWallet = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      client.release();
      if (prior.status === 'successful') {
        return res.status(200).json({ ok: true, status: 'successful', amount: prior.amount, balance: currentWallet.rows[0]?.balance, duplicate: true });
      }
      if (prior.status === 'failed') {
        return res.status(409).json({ ok: false, status: 'failed', message: 'This deposit operation was already rejected; start a new request only after checking the wallet ledger.' });
      }
      return res.status(202).json({ ok: false, status: prior.status, message: 'This operation is already processing or has an unknown provider outcome. Do not retry with a new key; contact support for reconciliation.' });
    }

    await client.query('BEGIN');
    const inserted = await client.query(
      "INSERT INTO servcul_operations(user_id,operation,idempotency_key,player_id,amount,status) VALUES($1,'deposit',$2,$3,$4,'processing') ON CONFLICT(user_id,operation,idempotency_key) DO NOTHING RETURNING *",
      [req.user.id, key, playerId, amount]
    );
    if (!inserted.rows[0]) {
      const priorResult = await client.query(
        "SELECT id,operation,amount,status,provider_response,created_at FROM servcul_operations WHERE user_id=$1 AND operation='deposit' AND idempotency_key=$2",
        [req.user.id, key]
      );
      const prior = priorResult.rows[0];
      const currentWallet = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      await client.query('ROLLBACK');
      client.release();
      if (!prior) return res.status(409).json({ error: 'Idempotent operation could not be loaded' });
      if (prior.status === 'successful') {
        return res.status(200).json({ ok: true, status: 'successful', amount: prior.amount, balance: currentWallet.rows[0]?.balance, duplicate: true });
      }
      if (prior.status === 'failed') {
        return res.status(409).json({ ok: false, status: 'failed', message: 'This deposit operation was already rejected; start a new request only after checking the wallet ledger.' });
      }
      return res.status(202).json({ ok: false, status: prior.status, message: 'This operation is already processing or has an unknown provider outcome. Do not retry with a new key; contact support for reconciliation.' });
    }
    operation = inserted.rows[0];

    const wallet = await client.query('SELECT balance,reserved_balance FROM wallets WHERE user_id=$1 FOR UPDATE', [req.user.id]);
    if (!wallet.rows[0] || Number(wallet.rows[0].balance) < Number(amount)) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(400).json({ error: 'Insufficient wallet balance' });
    }
    const updated = await client.query(
      'UPDATE wallets SET balance=balance-$1,reserved_balance=reserved_balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [amount, req.user.id]
    );
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','reserve',$2,$3,$4,'pending','Servcul player deposit reserved',$5)",
      [req.user.id, amount, updated.rows[0].balance, ref('SVD'), JSON.stringify({ operationId: operation.id })]
    );
    await client.query('COMMIT');
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    client?.release();
    return next(error);
  }
  client.release();

  let providerConfirmed = false;
  try {
    const provider = await servcul.deposit(playerId, amount);
    if (provider.success === false || provider.success === 'false') {
      throw new servcul.ProviderError(provider.message || 'Servcul rejected the deposit', false);
    }
    // servcul.deposit() normalizes a structured HTTP 2xx response to success
    // unless Servcul explicitly returned success:false (handled by the service).
    providerConfirmed = true;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const w = await c.query(
        'UPDATE wallets SET reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance',
        [amount, req.user.id]
      );
      if (!w.rows[0]) throw new Error('Wallet reserve mismatch; manual reconciliation required');
      await c.query(
        "UPDATE wallet_transactions SET status='successful',description='Servcul player deposit confirmed' WHERE metadata->>'operationId'=$1 AND user_id=$2",
        [operation.id, req.user.id]
      );
      await c.query(
        "UPDATE servcul_operations SET status='successful',provider_response=$1,updated_at=NOW() WHERE id=$2",
        [JSON.stringify(provider), operation.id]
      );
      await c.query('COMMIT');

      // Deposit completion is independent from Partner Check.
      // Partner Check is an explicit user action via POST /api/mobcash/send.
      return res.status(201).json({
        ok: true,
        status: 'successful',
        amount,
        balance: w.rows[0].balance,
        provider
      });
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally { c.release(); }
  } catch (error) {
    if (error.outcomeUnknown || providerConfirmed) {
      await pool.query(
        "UPDATE servcul_operations SET status='unknown',provider_response=$1,updated_at=NOW() WHERE id=$2",
        [JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null }), operation.id]
      );
      return res.status(202).json({ ok: false, status: 'unknown', message: 'Provider outcome is unknown. Funds remain reserved; do not retry with a new key. Contact support for reconciliation.' });
    }
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const w = await c.query(
        'UPDATE wallets SET balance=balance+$1,reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance',
        [amount, req.user.id]
      );
      if (w.rows[0]) {
        await c.query(
          "UPDATE wallet_transactions SET status='reversed',description='Servcul rejected deposit; reserve released' WHERE metadata->>'operationId'=$1 AND user_id=$2",
          [operation.id, req.user.id]
        );
        await c.query(
          "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'refund','release',$2,$3,$4,'successful','Servcul deposit rejected; funds released',$5)",
          [req.user.id, amount, w.rows[0].balance, ref('REL'), JSON.stringify({ operationId: operation.id })]
        );
      }
      await c.query(
        "UPDATE servcul_operations SET status='failed',provider_response=$1,updated_at=NOW() WHERE id=$2",
        [JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null }), operation.id]
      );
      await c.query('COMMIT');
    } catch (dbError) {
      await c.query('ROLLBACK');
      return next(dbError);
    } finally { c.release(); }
    return res.status(400).json({ ok: false, status: 'failed', message: error.message || 'Servcul deposit rejected; funds released' });
  }
});


// Credit a confirmed company payout exactly once. The operation row lock and
// wallet ledger write share one DB transaction, so retries cannot double-credit.
async function finalizeConfirmedPayout(operationId, userId, playerId, provider) {
  const amountText = String((provider && (provider.summa ?? provider.Summa)) ?? '').trim();
  const amountNumber = Number(amountText);
  if (!Number.isFinite(amountNumber) || amountNumber <= 0 || !/^\d+(?:\.\d{1,2})?$/.test(amountText)) {
    throw new Error('Confirmed payout response has an invalid amount.');
  }
  const amount = amountNumber.toFixed(2);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const locked = await c.query(
      "SELECT id,user_id,player_id,status,amount,provider_response FROM servcul_operations WHERE id=$1 AND user_id=$2 AND operation='payout' FOR UPDATE",
      [operationId, userId]
    );
    const op = locked.rows[0];
    if (!op) throw new Error('Payout operation not found.');
    if (op.status === 'successful') {
      const current = await c.query('SELECT balance FROM wallets WHERE user_id=$1', [userId]);
      await c.query('COMMIT');
      return { alreadyCredited: true, amount: op.amount, balance: current.rows[0]?.balance };
    }
    const wallet = await c.query(
      'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [amount, userId]
    );
    if (!wallet.rows[0]) throw new Error('Wallet not found after confirmed payout.');
    await c.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','credit',$2,$3,$4,'successful','Servcul payout confirmed and wallet credited',$5)",
      [userId, amount, wallet.rows[0].balance, ref('SVP'), JSON.stringify({ operationId, playerId, providerMessageId: provider.messageId ?? provider.MessageId ?? null })]
    );
    await c.query(
      "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3",
      [amount, JSON.stringify(provider), operationId]
    );
    await c.query('COMMIT');
    return { alreadyCredited: false, amount, balance: wallet.rows[0].balance };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    c.release();
  }
}

function confirmedProviderResponse(value) {
  if (!value || typeof value !== 'object') return null;
  // New rows store the normalized response directly. Also accept the wrapper
  // used by earlier builds when a credit attempt failed after provider success.
  const candidate = value.provider && typeof value.provider === 'object' ? value.provider : value;
  const success = candidate.success ?? candidate.Success;
  const amount = candidate.summa ?? candidate.Summa;
  if ((success === true || success === 'true' || success === 1 || success === '1') && amount !== undefined && amount !== null) return candidate;
  const nested = value.providerResponse && typeof value.providerResponse === 'object'
    ? value.providerResponse.body : null;
  if (nested && typeof nested === 'object') {
    const nestedSuccess = nested.success ?? nested.Success;
    const nestedAmount = nested.summa ?? nested.Summa;
    if ((nestedSuccess === true || nestedSuccess === 'true' || nestedSuccess === 1 || nestedSuccess === '1') && nestedAmount !== undefined && nestedAmount !== null) return nested;
  }
  return null;
}

// Company payout -> exact confirmed summa credited to Auto Pay. The provider
// is called only for a newly-created operation; retries only finalize saved success.
router.post('/payout', operationLimit, async (req, res, next) => {
  let client;
  let operation;
  const key = keyFrom(req);
  let playerId;
  try {
    playerId = playerSchema.parse(req.body.playerId);
    const code = String(req.body.code || '').trim();
    if (!code || code.length > 120) return res.status(400).json({ ok: false, status: 'failed', error: 'Enter a valid withdrawal code.' });
    if (!validKey(key)) return res.status(400).json({ ok: false, status: 'failed', error: 'A unique Idempotency-Key (8–100 chars) is required' });
    if (String(req.user.servcul_user_id || '') !== playerId) {
      return res.status(400).json({ ok: false, status: 'failed', error: 'Verify and link this Servcul player ID first' });
    }

    client = await pool.connect();
    const priorResult = await client.query(
      "SELECT id,player_id,amount,status,provider_response FROM servcul_operations WHERE user_id=$1 AND operation='payout' AND idempotency_key=$2",
      [req.user.id, key]
    );
    if (priorResult.rows[0]) {
      const prior = priorResult.rows[0];
      client.release(); client = null;
      if (prior.status === 'successful') {
        const wallet = await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
        return res.json({ ok: true, status: 'successful', amount: prior.amount, balance: wallet.rows[0]?.balance, duplicate: true, provider: prior.provider_response });
      }
      if (prior.status === 'failed') return res.status(409).json({ ok: false, status: 'failed', message: 'This payout was already rejected.' });
      const savedSuccess = confirmedProviderResponse(prior.provider_response);
      if (savedSuccess) {
        try {
          const credited = await finalizeConfirmedPayout(prior.id, req.user.id, prior.player_id, savedSuccess);
          return res.status(200).json({ ok: true, status: 'successful', amount: credited.amount, balance: credited.balance, duplicate: true, recovered: true, provider: savedSuccess });
        } catch (creditError) {
          return res.status(202).json({ ok: false, status: 'unknown', message: 'Company payout is confirmed. Wallet credit is being retried safely; do not submit the withdrawal code again.', operationId: prior.id });
        }
      }
      return res.status(202).json({ ok: false, status: prior.status, message: 'Company result is not confirmed yet. Do not submit the withdrawal code again.', operationId: prior.id });
    }

    await client.query('BEGIN');
    const inserted = await client.query(
      "INSERT INTO servcul_operations(user_id,operation,idempotency_key,player_id,amount,status) VALUES($1,'payout',$2,$3,NULL,'processing') ON CONFLICT(user_id,operation,idempotency_key) DO NOTHING RETURNING id",
      [req.user.id, key, playerId]
    );
    if (!inserted.rows[0]) {
      await client.query('ROLLBACK');
      client.release(); client = null;
      return res.status(202).json({ ok: false, status: 'processing', message: 'This payout is already processing. Do not submit it again.' });
    }
    operation = inserted.rows[0];
    await client.query('COMMIT');
    client.release(); client = null;

    let provider;
    try {
      provider = await servcul.payout(playerId, code);
    } catch (error) {
      const status = error.outcomeUnknown ? 'unknown' : 'failed';
      await pool.query(
        'UPDATE servcul_operations SET status=$1,provider_response=$2,updated_at=NOW() WHERE id=$3 AND status <> \'successful\'',
        [status, JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null }), operation.id]
      );
      if (status === 'unknown') return res.status(202).json({ ok: false, status: 'unknown', message: 'Company response is not confirmed. Do not submit the code again.', operationId: operation.id });
      return res.status(400).json({ ok: false, status: 'failed', message: error.message || 'Company rejected the withdrawal.' });
    }

    const success = provider && (provider.success === true || provider.success === 'true' || provider.success === 1 || provider.success === '1');
    if (!success) {
      const knownFailure = provider && (provider.success === false || provider.success === 'false');
      await pool.query(
        'UPDATE servcul_operations SET status=$1,provider_response=$2,updated_at=NOW() WHERE id=$3',
        [knownFailure ? 'failed' : 'unknown', JSON.stringify(provider || {}), operation.id]
      );
      if (knownFailure) return res.status(400).json({ ok: false, status: 'failed', message: String(provider.message || 'Company rejected the withdrawal.').slice(0, 400), provider });
      return res.status(202).json({ ok: false, status: 'unknown', message: 'Company did not return a confirmed result. Do not submit the code again.', operationId: operation.id });
    }

    // Persist the confirmed response BEFORE wallet credit. If the DB credit
    // transaction fails, the same idempotency key can safely resume from here.
    await pool.query(
      "UPDATE servcul_operations SET status='unknown',provider_response=$1,updated_at=NOW() WHERE id=$2",
      [JSON.stringify(provider), operation.id]
    );
    try {
      const credited = await finalizeConfirmedPayout(operation.id, req.user.id, playerId, provider);
      return res.status(201).json({ ok: true, status: 'successful', amount: credited.amount, balance: credited.balance, provider });
    } catch (creditError) {
      return res.status(202).json({ ok: false, status: 'unknown', message: 'Company payout succeeded. Wallet credit is safely saved and can be resumed; do not submit the withdrawal code again.', operationId: operation.id });
    }
  } catch (error) {
    if (client) { await client.query('ROLLBACK').catch(() => {}); client.release(); }
    return next(error);
  }
});

router.get('/status', (_req, res) => {
  res.json({ ok: true, service: 'Servcul API', configured: Boolean(getEnv('SERVCUL_HASH') && getEnv('SERVCUL_CASHIERPASS') && (getEnv('SERVCUL_CASHDESK_ID') || getEnv('SERVCUL_CASHDESKID'))) });
});

module.exports = router;
