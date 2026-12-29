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

// All Mini App users share one Servcul cashdesk. Serialize payout calls across
// Worker isolates using a PostgreSQL session advisory lock, with a short
// spacing between provider requests to avoid cashdesk-wide burst throttling.
const SERVCUL_PAYOUT_LOCK_ID = 77432101;
async function withGlobalPayoutQueue(work) {
  const lockClient = await pool.connect();
  let transactionOpen = false;
  try {
    await lockClient.query('BEGIN');
    transactionOpen = true;
    // Transaction-scoped advisory locks work with pooled Hyperdrive connections.
    await lockClient.query('SELECT pg_advisory_xact_lock($1)', [SERVCUL_PAYOUT_LOCK_ID]);
    await lockClient.query('SELECT pg_sleep(2)');
    const result = await work();
    await lockClient.query('COMMIT');
    transactionOpen = false;
    return result;
  } finally {
    if (transactionOpen) await lockClient.query('ROLLBACK').catch(() => {});
    lockClient.release();
  }
}

// Only accept explicit amount fields from known provider response containers.
function extractConfirmedPayoutAmount(value) {
  return servcul.extractPayoutAmount(value);
}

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
// Deposit has no app-side per-minute request cap; wallet balance, idempotency, and provider responses still govern each request.
router.post('/deposit', async (req, res, next) => {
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

// Confirmed Servcul payout -> atomically credit the user's Auto Pay PRO wallet.
// Idempotency prevents duplicate provider calls and duplicate wallet credits.
router.post('/payout', operationLimit, async (req, res, next) => {
  let client;
  let operation;
  const key = keyFrom(req);
  try {
    const playerId = playerSchema.safeParse(req.body.playerId);
    const code = z.string().trim().min(1).max(200).safeParse(req.body.code);
    if (!playerId.success || !code.success) {
      return res.status(400).json({ ok: false, success: false, status: 'failed', message: 'Valid playerId and withdrawal code are required.' });
    }
    if (!validKey(key)) {
      return res.status(400).json({ ok: false, success: false, status: 'failed', message: 'A unique Idempotency-Key is required.' });
    }
    if (String(req.user.servcul_user_id || '') !== playerId.data) {
      return res.status(400).json({ ok: false, success: false, status: 'failed', message: 'Verify this Servcul player ID first.' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const inserted = await client.query(
      "INSERT INTO servcul_operations(user_id,operation,idempotency_key,player_id,status) VALUES($1,'payout',$2,$3,'processing') ON CONFLICT(user_id,operation,idempotency_key) DO NOTHING RETURNING *",
      [req.user.id, key, playerId.data]
    );
    if (!inserted.rows[0]) {
      const priorResult = await client.query(
        "SELECT id,amount,status,provider_response FROM servcul_operations WHERE user_id=$1 AND operation='payout' AND idempotency_key=$2 FOR UPDATE",
        [req.user.id, key]
      );
      const prior = priorResult.rows[0];
      if (!prior) {
        await client.query('ROLLBACK');
        client.release(); client = null;
        return res.status(409).json({ ok: false, success: false, status: 'failed', message: 'Could not load the original payout operation.' });
      }
      // A confirmed payout with a pending wallet credit is reconciled locally.
      // This path never calls Servcul again and checks the ledger before crediting.
      if (prior.status === 'credit_pending') {
        const recoveredAmount = prior.amount && Number(prior.amount) > 0
          ? money(prior.amount)
          : extractConfirmedPayoutAmount(prior.provider_response);
        if (!recoveredAmount) {
          const current = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
          await client.query('COMMIT');
          client.release(); client = null;
          return res.status(202).json({ ok: false, success: false, status: 'credit_pending', balance: Number(current.rows[0]?.balance || 0), message: 'Servcul payout was confirmed, but its exact amount is not present in the saved response. Manual amount verification is required; do not resubmit this code.' });
        }
        const priorCredit = await client.query(
          "SELECT id FROM wallet_transactions WHERE user_id=$1 AND metadata->>'operationId'=$2 AND direction='credit' AND status='successful' LIMIT 1",
          [req.user.id, String(prior.id)]
        );
        let balance;
        if (priorCredit.rows[0]) {
          const current = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
          balance = current.rows[0]?.balance;
        } else {
          const credited = await client.query(
            'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
            [recoveredAmount, req.user.id]
          );
          if (!credited.rows[0]) throw new Error('Wallet account not found while reconciling confirmed payout.');
          balance = credited.rows[0].balance;
          await client.query(
            "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful','Previously confirmed Servcul payout reconciled to wallet',$5)",
            [req.user.id, recoveredAmount, balance, ref('WDR'), JSON.stringify({ operationId: prior.id, playerId: playerId.data, reconciled: true })]
          );
        }
        await client.query(
          "UPDATE servcul_operations SET amount=$1,status='successful',updated_at=NOW() WHERE id=$2 AND status='credit_pending'",
          [recoveredAmount, prior.id]
        );
        await client.query('COMMIT');
        client.release(); client = null;
        return res.json({ ok: true, success: true, status: 'successful', summa: Number(recoveredAmount), amount: Number(recoveredAmount), balance: Number(balance), duplicate: true, reconciled: true, message: 'Previously confirmed Servcul payout credited successfully.' });
      }
      // A provider HTTP 429 confirms that the payout was not accepted.
      // Re-open this exact operation for a safe retry with the SAME idempotency key.
      // The row lock above ensures concurrent retries cannot both start the provider call.
      if (prior.status === 'rate_limited') {
        const retried = await client.query(
          "UPDATE servcul_operations SET status='processing',provider_response=NULL,updated_at=NOW() WHERE id=$1 AND status='rate_limited' RETURNING *",
          [prior.id]
        );
        if (!retried.rows[0]) {
          await client.query('ROLLBACK');
          client.release(); client = null;
          return res.status(202).json({ ok: false, success: false, status: 'processing', message: 'This payout is already being retried. Please wait for the result.' });
        }
        operation = retried.rows[0];
        await client.query('COMMIT');
        client.release();
        client = null;
      } else {
        const walletResult = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
        await client.query('COMMIT');
        client.release();
        client = null;
        if (prior.status === 'successful') {
          return res.json({ ok: true, success: true, status: 'successful', summa: Number(prior.amount), amount: Number(prior.amount), balance: Number(walletResult.rows[0]?.balance || 0), duplicate: true });
        }
        if (prior.status === 'failed') {
          return res.status(409).json({ ok: false, success: false, status: 'failed', message: 'This withdrawal code was already rejected. Check the code before starting a new request.' });
        }
        return res.status(202).json({ ok: false, success: false, status: prior.status, message: prior.status === 'unknown'
          ? 'Servcul outcome is not confirmed. Do not submit a different key; contact support for reconciliation.'
          : 'This payout is already being processed. Do not submit it again.' });
      }
    }
    if (!operation) {
      operation = inserted.rows[0];
      await client.query('COMMIT');
      client.release();
      client = null;
    }

    let provider;
    try {
      provider = await withGlobalPayoutQueue(() => servcul.payout(playerId.data, code.data));
    } catch (error) {
      const rateLimited = Number(error.statusCode) === 429;
      const nextStatus = error.outcomeUnknown ? 'unknown' : (rateLimited ? 'rate_limited' : 'failed');
      await pool.query(
        "UPDATE servcul_operations SET status=$1,provider_response=$2,updated_at=NOW() WHERE id=$3 AND status='processing'",
        [nextStatus, JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null, retryAfterMs: error.retryAfterMs || null }), operation.id]
      );
      if (error.outcomeUnknown) {
        return res.status(202).json({ ok: false, success: false, status: 'unknown', message: 'Servcul response could not be confirmed. Do not retry with a new key; contact support before submitting again.' });
      }
      if (rateLimited) {
        return res.status(429).json({ ok: false, success: false, status: 'rate_limited', retryAfterMs: error.retryAfterMs || 5000, message: 'Servcul cashdesk is busy. Wait briefly, then submit the same withdrawal code again. This request was rate-limited, not confirmed as a successful payout.' });
      }
      return res.status(400).json({ ok: false, success: false, status: 'failed', message: error.message || 'Servcul rejected the withdrawal code.' });
    }

    if (provider.success !== true) {
      await pool.query(
        "UPDATE servcul_operations SET status='failed',provider_response=$1,updated_at=NOW() WHERE id=$2 AND status='processing'",
        [JSON.stringify(provider), operation.id]
      );
      return res.status(400).json({ ok: false, success: false, status: 'failed', message: provider.message || 'Servcul did not confirm this payout as successful.' });
    }

    // The provider may return the confirmed amount inside nested data/result/response
    // objects or under a PascalCase/alternate explicit amount field.
    const rawAmount = extractConfirmedPayoutAmount(provider);
    let amount;
    try {
      if (!rawAmount) throw new Error('Servcul confirmed payout but did not return an explicit amount field.');
      amount = money(rawAmount);
      if (Number(amount) > 100000000) throw new Error('Payout amount exceeds the supported limit.');
    } catch (error) {
      await pool.query(
        "UPDATE servcul_operations SET status='credit_pending',provider_response=$1,updated_at=NOW() WHERE id=$2 AND status='processing'",
        [JSON.stringify({ provider, message: error.message }), operation.id]
      );
      return res.status(202).json({ ok: false, success: false, status: 'credit_pending', message: 'Servcul confirmed the payout but returned an invalid amount. Wallet credit needs support review; do not resubmit this code.' });
    }

    const creditClient = await pool.connect();
    try {
      await creditClient.query('BEGIN');
      const wallet = await creditClient.query(
        'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
        [amount, req.user.id]
      );
      if (!wallet.rows[0]) throw new Error('Wallet account not found for confirmed payout.');
      await creditClient.query(
        "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful','Servcul withdrawal credited to Auto Pay PRO wallet',$5)",
        [req.user.id, amount, wallet.rows[0].balance, ref('WDR'), JSON.stringify({ operationId: operation.id, playerId: playerId.data })]
      );
      await creditClient.query(
        "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3 AND status='processing'",
        [amount, JSON.stringify(provider), operation.id]
      );
      await creditClient.query('COMMIT');
      return res.json({
        ok: true, success: true, status: 'successful',
        summa: Number(amount), amount: Number(amount), balance: Number(wallet.rows[0].balance),
        message: provider.message || 'Withdrawal confirmed and credited to your Auto Pay PRO wallet.'
      });
    } catch (error) {
      await creditClient.query('ROLLBACK').catch(() => {});
      await pool.query(
        "UPDATE servcul_operations SET status='credit_pending',amount=$1,provider_response=$2,updated_at=NOW() WHERE id=$3 AND status='processing'",
        [amount, JSON.stringify({ provider, walletCreditError: error.message }), operation.id]
      ).catch(() => {});
      return res.status(202).json({ ok: false, success: false, status: 'credit_pending', message: 'Servcul confirmed the payout, but wallet credit needs reconciliation. Do not submit this code again.' });
    } finally {
      creditClient.release();
    }
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client?.release();
  }
});

router.get('/status', (_req, res) => {
  res.json({ ok: true, service: 'Servcul API', configured: Boolean(getEnv('SERVCUL_HASH') && getEnv('SERVCUL_CASHIERPASS') && (getEnv('SERVCUL_CASHDESK_ID') || getEnv('SERVCUL_CASHDESKID'))) });
});

module.exports = router;
