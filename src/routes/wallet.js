const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('../db');
const { auth } = require('../middleware/auth');
const { money, ref } = require('../utils');
const servcul = require('../services/servcul');
const { notifyAdmin } = require('../services/notifications');

router.use(auth);

function transferError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Look up another active Mini App account by its public six-digit ID.
router.get('/account/:accountCode', async (req, res, next) => {
  try {
    const accountCode = String(req.params.accountCode || '').trim();
    if (!/^\d{6}$/.test(accountCode)) return res.status(400).json({ error: 'Enter a valid 6-digit Account ID.' });
    const found = await pool.query(
      "SELECT id,name,account_code FROM users WHERE account_code=$1 AND status='active' AND role='user' LIMIT 1",
      [accountCode]
    );
    const recipient = found.rows[0];
    if (!recipient) return res.status(404).json({ error: 'No active account was found for this ID.' });
    if (String(recipient.id) === String(req.user.id)) return res.status(400).json({ error: 'You cannot transfer money to your own account.' });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, account: { accountCode: recipient.account_code, name: recipient.name } });
  } catch (error) { next(error); }
});

// Atomic Mini App wallet-to-wallet transfer. Both balances and both ledger entries
// are committed together, so a partial transfer cannot occur.
router.post('/transfer', async (req, res, next) => {
  const parsed = z.object({
    accountCode: z.string().trim().regex(/^\d{6}$/),
    amount: z.coerce.number().finite().positive().max(1000000)
  }).safeParse(req.body || {});
  const key = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid 6-digit Account ID and transfer amount.' });
  if (key.length < 8 || key.length > 100) return res.status(400).json({ error: 'A unique transfer request key is required.' });

  const amount = money(parsed.data.amount);
  if (Number(amount) <= 0) return res.status(400).json({ error: 'Transfer amount must be at least ৳0.01.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const found = await client.query(
      "SELECT id,name,account_code FROM users WHERE account_code=$1 AND status='active' AND role='user' LIMIT 1",
      [parsed.data.accountCode]
    );
    const recipient = found.rows[0];
    if (!recipient) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Recipient account was not found or is not active.' });
    }
    if (String(recipient.id) === String(req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You cannot transfer money to your own account.' });
    }

    const walletRows = await client.query(
      'SELECT user_id,balance FROM wallets WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
      [[req.user.id, recipient.id]]
    );
    const byUser = new Map(walletRows.rows.map(row => [String(row.user_id), row]));
    const senderWallet = byUser.get(String(req.user.id));
    const recipientWallet = byUser.get(String(recipient.id));
    if (!senderWallet || !recipientWallet) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'One of the wallet accounts is not ready. Please contact support.' });
    }

    const prior = await client.query(
      'SELECT id,recipient_user_id,amount FROM wallet_transfers WHERE sender_user_id=$1 AND idempotency_key=$2 LIMIT 1',
      [req.user.id, key]
    );
    if (prior.rows[0]) {
      const sameRequest = String(prior.rows[0].recipient_user_id) === String(recipient.id) && Number(prior.rows[0].amount) === Number(amount);
      const current = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      await client.query('ROLLBACK');
      if (!sameRequest) return res.status(409).json({ error: 'This transfer key was already used for a different request.' });
      return res.json({ ok: true, status: 'successful', duplicate: true, amount: Number(amount), balance: Number(current.rows[0]?.balance || 0), recipient: { name: recipient.name, accountCode: recipient.account_code } });
    }

    if (Number(senderWallet.balance) < Number(amount)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Insufficient wallet balance.' });
    }

    const transfer = await client.query(
      'INSERT INTO wallet_transfers(sender_user_id,recipient_user_id,amount,idempotency_key) VALUES($1,$2,$3,$4) ON CONFLICT(sender_user_id,idempotency_key) DO NOTHING RETURNING id',
      [req.user.id, recipient.id, amount, key]
    );
    if (!transfer.rows[0]) {
      const duplicate = await client.query(
        'SELECT recipient_user_id,amount FROM wallet_transfers WHERE sender_user_id=$1 AND idempotency_key=$2 LIMIT 1',
        [req.user.id, key]
      );
      const current = await client.query('SELECT balance FROM wallets WHERE user_id=$1', [req.user.id]);
      await client.query('ROLLBACK');
      if (!duplicate.rows[0] || String(duplicate.rows[0].recipient_user_id) !== String(recipient.id) || Number(duplicate.rows[0].amount) !== Number(amount)) {
        return res.status(409).json({ error: 'This transfer key was already used for a different request.' });
      }
      return res.json({ ok: true, status: 'successful', duplicate: true, amount: Number(amount), balance: Number(current.rows[0]?.balance || 0), recipient: { name: recipient.name, accountCode: recipient.account_code } });
    }

    const senderUpdated = await client.query(
      'UPDATE wallets SET balance=balance-$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [amount, req.user.id]
    );
    const recipientUpdated = await client.query(
      'UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [amount, recipient.id]
    );
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','debit',$2,$3,$4,'successful',$5,$6)",
      [req.user.id, amount, senderUpdated.rows[0].balance, ref('TRF'), 'Wallet transfer sent to ' + recipient.name, JSON.stringify({ transferId: transfer.rows[0].id, recipientAccountCode: recipient.account_code })]
    );
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6)",
      [recipient.id, amount, recipientUpdated.rows[0].balance, ref('TRF'), 'Wallet transfer received from ' + req.user.name, JSON.stringify({ transferId: transfer.rows[0].id, senderAccountCode: req.user.account_code || null })]
    );
    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({
      ok: true, status: 'successful', amount: Number(amount),
      balance: Number(senderUpdated.rows[0].balance),
      recipient: { name: recipient.name, accountCode: recipient.account_code }
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally { client?.release(); }
});


router.get('/', async (req, res, next) => {
  try {
    const w = await pool.query(
      'SELECT currency,balance,reserved_balance,updated_at FROM wallets WHERE user_id=$1',
      [req.user.id]
    );
    const t = await pool.query(
      'SELECT id,type,direction,amount,balance_after,reference,status,description,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id]
    );
    const [mfs, player] = await Promise.all([
      pool.query(
        "SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS count, COALESCE(SUM(amount) FILTER (WHERE payment_method='bKash'),0) AS bkash, COUNT(*) FILTER (WHERE payment_method='bKash') AS bkash_count, COALESCE(SUM(amount) FILTER (WHERE payment_method='Nagad'),0) AS nagad, COUNT(*) FILTER (WHERE payment_method='Nagad') AS nagad_count FROM add_balance_requests WHERE user_id=$1 AND status='successful'",
        [req.user.id]
      ),
      pool.query(
        "SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS count FROM servcul_operations WHERE user_id=$1 AND operation='deposit' AND status='successful'",
        [req.user.id]
      )
    ]);
    const m = mfs.rows[0] || {};
    const p = player.rows[0] || {};
    res.json({ wallet: w.rows[0], transactions: t.rows, analysis: {
      walletDepositTotal: Number(m.total || 0),
      walletDepositCount: Number(m.count || 0),
      bkashTotal: Number(m.bkash || 0),
      bkashCount: Number(m.bkash_count || 0),
      nagadTotal: Number(m.nagad || 0),
      nagadCount: Number(m.nagad_count || 0),
      playerDepositTotal: Number(p.total || 0),
      playerDepositCount: Number(p.count || 0),
      totalMoneyIn: Number(m.total || 0),
      netCashflow: Number(m.total || 0)
    } });
  } catch (error) { next(error); }
});

// Compatibility endpoint for older frontend builds. New clients should use /api/servcul/player.
router.post('/link-servcul', async (req, res, next) => {
  try {
    const userId = z.string().trim().min(1).max(100).parse(req.body.servculUserId);
    const profile = await servcul.player(userId);
    if (String(profile.userId) !== userId) {
      return res.status(400).json({ error: 'Servcul player verification failed' });
    }
    const saved = await pool.query(
      'UPDATE users SET servcul_user_id=$1,servcul_player_name=$2,updated_at=NOW() WHERE id=$3 RETURNING servcul_user_id,servcul_player_name',
      [userId, String(profile.name || '').slice(0, 160), req.user.id]
    );
    if (!saved.rows[0]) return res.status(404).json({ error: 'User account not found' });
    res.json({ message: 'Servcul account linked', player: saved.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'This Servcul player is already linked to another account' });
    next(error);
  }
});

// Disabled to prevent unverified or duplicate wallet credits. Use a verified payment gateway when available.
router.post('/deposit', (_req, res) => res.status(410).json({
  error: 'This legacy endpoint is disabled. Use /api/servcul/deposit for a confirmed player deposit; Add Funds needs a separate verified payment gateway.'
}));


router.get('/requests', async (req, res, next) => {
  try {
    const q = await pool.query(
      'SELECT id,kind,amount,status,external_reference,admin_note,created_at,updated_at FROM payment_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',
      [req.user.id]
    );
    res.json({ requests: q.rows });
  } catch (error) { next(error); }
});

module.exports = router;
