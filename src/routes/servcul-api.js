const router = require('express').Router();
const { z } = require('zod');
const crypto = require('node:crypto');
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

// Collect payout amount fields from nested Servcul response envelopes.
// Prefer the documented "summa" field, while accepting common provider wrappers.
function collectPayoutAmountCandidates(root) {
  const fields = ['summa', 'Summa', 'amount', 'Amount', 'transactionAmount', 'TransactionAmount'];
  const byField = Object.fromEntries(fields.map(field => [field, []]));
  const queue = [root];
  const seen = new Set();
  while (queue.length) {
    const value = queue.shift();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const field of fields) {
      if (Object.prototype.hasOwnProperty.call(value, field)) byField[field].push(value[field]);
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return fields.flatMap(field => byField[field]);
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

// 1xBet/Servcul player -> Mini App wallet. Only a confirmed provider summa is credited.
router.post('/payout', operationLimit, async (req, res, next) => {
  const playerId = playerSchema.safeParse(req.body.playerId);
  // Legacy Mini App accepted payout codes up to 200 characters.
  const code = z.string().trim().min(1).max(200).safeParse(req.body.code);
  const key = keyFrom(req);
  if (!playerId.success || !code.success) return res.status(400).json({ error: 'Valid playerId and payout code are required' });
  if (!validKey(key)) return res.status(400).json({ error: 'A unique Idempotency-Key (8–100 chars) is required' });
  if (String(req.user.servcul_user_id || '') !== playerId.data) {
    return res.status(400).json({ error: 'Verify and link this Servcul player ID first' });
  }

  let operation;
  try {
    const inserted = await pool.query(
      "INSERT INTO servcul_operations(user_id,operation,idempotency_key,player_id,status) VALUES($1,'payout',$2,$3,'processing') ON CONFLICT(user_id,operation,idempotency_key) DO NOTHING RETURNING *",
      [req.user.id, key, playerId.data]
    );
    if (!inserted.rows[0]) {
      const priorResult = await pool.query(
        "SELECT id,operation,amount,status,provider_response,created_at FROM servcul_operations WHERE user_id=$1 AND operation='payout' AND idempotency_key=$2",
        [req.user.id, key]
      );
      const prior = priorResult.rows[0];
      const currentWallet = await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      if (!prior) return res.status(409).json({ error: 'Idempotent operation could not be loaded' });
      if (prior.status === 'successful') {
        return res.status(200).json({ ok: true, status: 'successful', amount: prior.amount, balance: currentWallet.rows[0]?.balance, duplicate: true });
      }
      if (prior.status === 'failed') {
        return res.status(409).json({ ok: false, status: 'failed', message: 'This payout operation was already rejected; use a new request only after checking the provider result.' });
      }
      return res.status(202).json({ ok: false, status: prior.status, message: 'This operation is already processing or has an unknown provider outcome. Do not retry with a new key; contact support for reconciliation.' });
    }
    operation = inserted.rows[0];
  } catch (error) { return next(error); }

  const payoutReference = 'SERVCUL-PAYOUT-' + crypto.createHash('sha256')
    .update('company-payout:' + String(req.user.id) + ':' + playerId.data + ':' + code.data)
    .digest('hex');

  // Match the previous MobCash Mini App: the same authenticated user, player ID,
  // and payout code must never add the same confirmed payout to the wallet twice.
  try {
    const priorCredit = await pool.query(
      "SELECT amount FROM wallet_transactions WHERE user_id=$1 AND reference=$2 AND status='successful' LIMIT 1",
      [req.user.id, payoutReference]
    );
    if (priorCredit.rows[0]) {
      const amount = Number(priorCredit.rows[0].amount);
      const wallet = await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      await pool.query(
        "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3",
        [amount, JSON.stringify({ alreadyCredited: true, payoutReference }), operation.id]
      );
      return res.status(200).json({ ok: true, status: 'successful', amount, summa: amount, balance: wallet.rows[0]?.balance, alreadyCredited: true });
    }

    const provider = await servcul.payout(playerId.data, code.data);
    if (provider.success === false || provider.success === 'false') {
      throw new servcul.ProviderError(provider.message || 'Servcul rejected the payout', false);
    }
    if (provider.success !== true) {
      throw new servcul.ProviderError('Servcul response did not confirm the payout; outcome unknown', true);
    }
    // Keep the legacy MobCash rule: an explicit provider success is required,
    // then credit the actual positive payout amount exactly once. Some Servcul
    // responses include a zero/default "summa" alongside a populated amount or
    // transaction.amount; do not let that placeholder mask the real amount.
    const amountCandidates = collectPayoutAmountCandidates(provider);
    const validAmounts = amountCandidates
      .filter(value => value !== undefined && value !== null && value !== '')
      .map(value => Number(value))
      .filter(value => Number.isFinite(value) && value > 0);
    if (!validAmounts.length) {
      const sawZero = amountCandidates.some(value => value !== undefined && value !== null && value !== '' && Number(value) === 0);
      throw new servcul.ProviderError(
        sawZero
          ? 'Servcul confirmed the payout but did not provide a positive payout amount. No wallet credit was made; manual reconciliation is required.'
          : 'Servcul confirmed the payout but its response did not contain a readable payout amount. No wallet credit was made; manual reconciliation is required.',
        true,
        provider
      );
    }
    const amount = money(validAmounts[0]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Serialize same-code credits across distinct request idempotency keys.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [payoutReference]);
      const prior = await c.query(
        "SELECT amount FROM wallet_transactions WHERE user_id=$1 AND reference=$2 AND status='successful' LIMIT 1",
        [req.user.id, payoutReference]
      );
      if (prior.rows[0]) {
        const alreadyAmount = Number(prior.rows[0].amount);
        const current = await c.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
        await c.query(
          "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3",
          [alreadyAmount, JSON.stringify({ alreadyCredited: true, payoutReference, provider }), operation.id]
        );
        await c.query('COMMIT');
        return res.status(200).json({ ok: true, status: 'successful', amount: alreadyAmount, summa: alreadyAmount, balance: current.rows[0]?.balance, alreadyCredited: true });
      }
      const w = await c.query(
        'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
        [amount, req.user.id]
      );
      if (!w.rows[0]) throw new Error('Wallet not found; manual reconciliation required');
      await c.query(
        "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful','Servcul payout credited',$5)",
        [req.user.id, amount, w.rows[0].balance, payoutReference, JSON.stringify({ operationId: operation.id, provider })]
      );
      await c.query(
        "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3",
        [amount, JSON.stringify(provider), operation.id]
      );
      await c.query('COMMIT');
      return res.status(201).json({ ok: true, status: 'successful', amount: Number(amount), summa: Number(amount), balance: w.rows[0].balance });
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally { c.release(); }
  } catch (error) {
    if (error.outcomeUnknown) {
      // If this payout code was already successfully credited in an earlier
      // request, reconcile the duplicate/cooldown response to that verified ledger entry.
      // Reconcile a committed wallet credit even if the provider response timed out.
      const priorCredit = await pool.query(
        "SELECT amount FROM wallet_transactions WHERE user_id=$1 AND status='successful' AND (reference=$2 OR metadata->>'operationId'=$3) ORDER BY created_at DESC LIMIT 1",
        [req.user.id, payoutReference, String(operation.id)]
      );
      if (priorCredit.rows[0]) {
        const amount = Number(priorCredit.rows[0].amount);
        const wallet = await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
        await pool.query(
          "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=$2,updated_at=NOW() WHERE id=$3",
          [amount, JSON.stringify({ alreadyCredited: true, payoutReference, message: error.message }), operation.id]
        );
        return res.status(200).json({ ok: true, status: 'successful', amount, summa: amount, balance: wallet.rows[0]?.balance, alreadyCredited: true });
      }
    }
    if (error.outcomeUnknown || (error instanceof Error && !('outcomeUnknown' in error))) {
      await pool.query(
        "UPDATE servcul_operations SET status='unknown',provider_response=$1,updated_at=NOW() WHERE id=$2",
        [JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null }), operation.id]
      );
      return res.status(202).json({ ok: false, status: 'unknown', message: 'Provider outcome is unknown. Wallet was not credited. Do not retry with a new key; contact support for reconciliation.' });
    }
    await pool.query(
      "UPDATE servcul_operations SET status='failed',provider_response=$1,updated_at=NOW() WHERE id=$2",
      [JSON.stringify({ message: error.message, providerResponse: error.providerResponse || null }), operation.id]
    );
    return res.status(400).json({ error: error.message || 'Servcul payout rejected; wallet not credited' });
  }
});




router.get('/payout/status', async (req, res, next) => {
  const key = keyFrom(req);
  if (!validKey(key)) return res.status(400).json({ ok: false, status: 'failed', message: 'A valid payout operation key is required.' });
  try {
    const found = await pool.query("SELECT amount,status,provider_response,updated_at FROM servcul_operations WHERE user_id=$1 AND operation='payout' AND idempotency_key=$2 LIMIT 1",[req.user.id,key]);
    const op = found.rows[0];
    // A missing ledger row means the payout request was never recorded by this API.
    // Return a readable final state so the Mini App can safely unlock a fresh attempt.
    if (!op) return res.json({ ok: true, status: 'not_found', message: 'No payout request was recorded. A new attempt is safe.' });
    if (op.status === 'successful') {
      const wallet = await pool.query('SELECT balance FROM wallets WHERE user_id=$1',[req.user.id]);
      return res.json({ok:true,status:'successful',amount:Number(op.amount),balance:wallet.rows[0]?.balance});
    }
    // Trust only a successful credit ledger row tied to this exact operation.
    const credited = await pool.query(
      "SELECT amount FROM wallet_transactions WHERE user_id=$1 AND status='successful' AND direction='credit' AND metadata->>'operationId'=(SELECT id::text FROM servcul_operations WHERE user_id=$1 AND operation='payout' AND idempotency_key=$2 LIMIT 1) ORDER BY created_at DESC LIMIT 1",
      [req.user.id,key]
    );
    if (credited.rows[0] && Number(credited.rows[0].amount)>0) {
      const amount=Number(credited.rows[0].amount);
      const wallet=await pool.query('SELECT balance FROM wallets WHERE user_id=$1',[req.user.id]);
      await pool.query(
        "UPDATE servcul_operations SET amount=$1,status='successful',provider_response=COALESCE(provider_response,'{}'::jsonb)||$2::jsonb,updated_at=NOW() WHERE user_id=$3 AND operation='payout' AND idempotency_key=$4",
        [amount,JSON.stringify({reconciledFromWalletLedger:true}),req.user.id,key]
      );
      return res.json({ok:true,status:'successful',amount,balance:wallet.rows[0]?.balance,reconciled:true});
    }
    if (op.status === 'failed') {
      const details=op.provider_response||{};
      return res.json({ok:true,status:'failed',message:details.message||details.error||'Servcul rejected this payout.'});
    }
    return res.json({ok:true,status:op.status==='processing'?'processing':'unknown',message:'Servcul has not confirmed a final result. Do not submit this code again.',updatedAt:op.updated_at});
  } catch(error){next(error);}
});

router.get('/status', (_req, res) => {
  res.json({ ok: true, service: 'Servcul API', configured: Boolean(getEnv('SERVCUL_HASH') && getEnv('SERVCUL_CASHIERPASS') && (getEnv('SERVCUL_CASHDESK_ID') || getEnv('SERVCUL_CASHDESKID'))) });
});

module.exports = router;
