const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('../db');
const { auth } = require('../middleware/auth');
const { money, ref } = require('../utils');
const servcul = require('../services/servcul');
const { notifyAdmin } = require('../services/notifications');

router.use(auth);


// Public six-digit account lookup for wallet transfers.
router.get('/account/:accountCode',async(req,res,next)=>{try{
 const code=String(req.params.accountCode||'').trim();if(!/^\d{6}$/.test(code))return res.status(400).json({error:'Enter a valid 6-digit Account ID.'});
 const q=await pool.query("SELECT id,name,account_code FROM users WHERE account_code=$1 AND status='active' AND role='user' LIMIT 1",[code]),u=q.rows[0];
 if(!u)return res.status(404).json({error:'No active account was found for this ID.'});
 if(String(u.id)===String(req.user.id))return res.status(400).json({error:'You cannot transfer money to your own account.'});
 res.set('Cache-Control','no-store');res.json({ok:true,account:{accountCode:u.account_code,name:u.name}});
}catch(e){next(e);}});
router.post('/transfer',async(req,res,next)=>{
 const parsed=z.object({accountCode:z.string().trim().regex(/^\d{6}$/),amount:z.coerce.number().finite().positive().max(1000000)}).safeParse(req.body||{});
 const key=String(req.headers['idempotency-key']||req.body?.idempotencyKey||'').trim();
 if(!parsed.success)return res.status(400).json({error:'Enter a valid 6-digit Account ID and transfer amount.'});
 if(key.length<8||key.length>100)return res.status(400).json({error:'A unique transfer request key is required.'});
 const amount=money(parsed.data.amount);if(Number(amount)<=0)return res.status(400).json({error:'Transfer amount must be at least ৳0.01.'});
 let c;try{c=await pool.connect();await c.query('BEGIN');
 const found=await c.query("SELECT id,name,account_code FROM users WHERE account_code=$1 AND status='active' AND role='user' LIMIT 1",[parsed.data.accountCode]),recipient=found.rows[0];
 if(!recipient){await c.query('ROLLBACK');return res.status(404).json({error:'Recipient account was not found or is not active.'});}
 if(String(recipient.id)===String(req.user.id)){await c.query('ROLLBACK');return res.status(400).json({error:'You cannot transfer money to your own account.'});}
 const wallets=await c.query('SELECT user_id,balance FROM wallets WHERE user_id=ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',[[req.user.id,recipient.id]]);
 const byUser=new Map(wallets.rows.map(x=>[String(x.user_id),x])),sender=byUser.get(String(req.user.id)),receiver=byUser.get(String(recipient.id));
 if(!sender||!receiver){await c.query('ROLLBACK');return res.status(409).json({error:'One of the wallet accounts is not ready.'});}
 const prior=await c.query('SELECT id,recipient_user_id,amount FROM wallet_transfers WHERE sender_user_id=$1 AND idempotency_key=$2',[req.user.id,key]);
 if(prior.rows[0]){const same=String(prior.rows[0].recipient_user_id)===String(recipient.id)&&Number(prior.rows[0].amount)===Number(amount),bal=await c.query('SELECT balance FROM wallets WHERE user_id=$1',[req.user.id]);await c.query('ROLLBACK');if(!same)return res.status(409).json({error:'This transfer key was already used for a different request.'});return res.json({ok:true,status:'successful',duplicate:true,amount:Number(amount),balance:Number(bal.rows[0]?.balance||0),recipient:{name:recipient.name,accountCode:recipient.account_code}});}
 if(Number(sender.balance)<Number(amount)){await c.query('ROLLBACK');return res.status(400).json({error:'Insufficient wallet balance.'});}
 const tr=await c.query('INSERT INTO wallet_transfers(sender_user_id,recipient_user_id,amount,idempotency_key) VALUES($1,$2,$3,$4) ON CONFLICT(sender_user_id,idempotency_key) DO NOTHING RETURNING id',[req.user.id,recipient.id,amount,key]);
 if(!tr.rows[0]){await c.query('ROLLBACK');return res.status(409).json({error:'Transfer request is already being processed.'});}
 const sb=await c.query('UPDATE wallets SET balance=balance-$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[amount,req.user.id]);
 const rb=await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[amount,recipient.id]);
 await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','debit',$2,$3,$4,'successful',$5,$6)",[req.user.id,amount,sb.rows[0].balance,ref('TRF'),'Wallet transfer sent to '+recipient.name,JSON.stringify({transferId:tr.rows[0].id,recipientAccountCode:recipient.account_code})]);
 await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful',$5,$6)",[recipient.id,amount,rb.rows[0].balance,ref('TRF'),'Wallet transfer received from '+req.user.name,JSON.stringify({transferId:tr.rows[0].id,senderAccountCode:req.user.account_code||null})]);
 await c.query('COMMIT');res.set('Cache-Control','no-store');return res.status(201).json({ok:true,status:'successful',amount:Number(amount),balance:Number(sb.rows[0].balance),recipient:{name:recipient.name,accountCode:recipient.account_code}});
 }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});next(e);}finally{c?.release();}
});

router.get('/', async (req, res, next) => {
  try {
    const w = await pool.query(
      'SELECT currency,balance,reserved_balance,updated_at FROM wallets WHERE user_id=$1',
      [req.user.id]
    );
    const t = await pool.query(
      `SELECT wt.id,wt.type,wt.direction,wt.amount,wt.balance_after,wt.reference,wt.status,wt.description,wt.created_at,so.player_id
       FROM wallet_transactions wt
       LEFT JOIN servcul_operations so
         ON so.id::text = wt.metadata->>'operationId' AND so.user_id = wt.user_id
       WHERE wt.user_id=$1
       ORDER BY wt.created_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.json({ wallet: w.rows[0], transactions: t.rows });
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


router.post('/cashouts',async(req,res,next)=>{let c;try{
 const method=String(req.body.method||''),phone=String(req.body.phone||''),amount=money(req.body.amount),key=String(req.headers['idempotency-key']||req.body.idempotencyKey||'').trim();
 if(!['bKash','Nagad'].includes(method))return res.status(400).json({error:'Choose bKash or Nagad'});
 if(!/^01[3-9]\d{8}$/.test(phone))return res.status(400).json({error:'Enter a valid Bangladesh mobile number'});
 if(key.length<8||key.length>100)return res.status(400).json({error:'A unique Idempotency-Key is required'});
 c=await pool.connect();await c.query('BEGIN');
 const feature=await c.query("SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='cashOut' LIMIT 1");
 if(feature.rows[0]&&(!feature.rows[0].enabled||feature.rows[0].payload?.enabled===false)){await c.query('ROLLBACK');return res.status(403).json({error:'Cash Out is disabled'});}
 const prior=await c.query('SELECT * FROM payment_requests WHERE user_id=$1 AND idempotency_key=$2',[req.user.id,key]);
 if(prior.rows[0]){await c.query('ROLLBACK');return res.json({request:prior.rows[0],duplicate:true});}
 const lim=(await c.query("SELECT payload FROM admin_content WHERE kind='app_settings' AND content_key='platform_limits' LIMIT 1")).rows[0]?.payload||{};
 const min=Number(lim.minCashOut)>=1?Number(lim.minCashOut):50,max=Number(lim.maxCashOut)>=min?Number(lim.maxCashOut):100000;
 if(Number(amount)<min||Number(amount)>max){await c.query('ROLLBACK');return res.status(400).json({error:'Cash Out amount must be between Tk '+min+' and Tk '+max});}
 const w=await c.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
 if(!w.rows[0]||Number(w.rows[0].balance)<Number(amount)){await c.query('ROLLBACK');return res.status(400).json({error:'Insufficient available balance'});}
 const r=await c.query("INSERT INTO payment_requests(user_id,kind,amount,status,idempotency_key,provider_response) VALUES($1,'withdrawal',$2,'pending',$3,$4) RETURNING *",[req.user.id,amount,key,JSON.stringify({cashOut:true,method,phone})]);
 const b=await c.query('UPDATE wallets SET balance=balance-$1,reserved_balance=reserved_balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[amount,req.user.id]);
 await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','reserve',$2,$3,$4,'pending','Cash Out requested; awaiting admin approval',$5)",[req.user.id,amount,b.rows[0].balance,ref('COUT'),JSON.stringify({paymentRequestId:r.rows[0].id,cashOut:true,method,phone})]);
 await c.query('COMMIT');void notifyAdmin({event:'New Cash Out request',amount:Number(amount),message:'Cash Out '+method+' '+phone+', Tk '+Number(amount).toFixed(2)+' from '+req.user.name+' ('+req.user.identifier+'). Request ID: '+r.rows[0].id}).catch(()=>{});
 res.status(201).json({message:'Cash Out request submitted for admin approval',request:r.rows[0],availableBalance:b.rows[0].balance});
 }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});if(e.code==='23505')return res.status(409).json({error:'Idempotency key already used'});next(e);}finally{c?.release();}});
router.post('/withdrawals', async (req, res, next) => {
  let client;
  try {
    client = await pool.connect();
    const amount = money(req.body.amount);
    const key = String(req.headers['idempotency-key'] || req.body.idempotencyKey || '').trim();
    if (key.length < 8 || key.length > 100) {
      return res.status(400).json({ error: 'A unique Idempotency-Key (8–100 chars) is required' });
    }

    await client.query('BEGIN');
    const prior = await client.query(
      'SELECT * FROM payment_requests WHERE user_id=$1 AND idempotency_key=$2',
      [req.user.id, key]
    );
    if (prior.rows[0]) {
      await client.query('ROLLBACK');
      return res.json({ request: prior.rows[0], duplicate: true });
    }
    const featureResult = await client.query("SELECT enabled,payload FROM admin_content WHERE kind='features' AND content_key='instantWithdraw' LIMIT 1");
    const featureRow = featureResult.rows[0];
    if (featureRow && (!featureRow.enabled || featureRow.payload?.enabled === false)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Instant withdrawals are currently disabled by the administrator.' });
    }
    const limitsResult = await client.query("SELECT payload FROM admin_content WHERE kind='app_settings' AND content_key='platform_limits' LIMIT 1");
    const limits = limitsResult.rows[0]?.payload || {};
    const maxDailyWithdrawal = Number.isFinite(Number(limits.maxWithdrawal)) && Number(limits.maxWithdrawal) > 0 ? Number(limits.maxWithdrawal) : 100000;
    const dailyResult = await client.query("SELECT COALESCE(SUM(amount),0) AS total FROM payment_requests WHERE user_id=$1 AND kind='withdrawal' AND status IN ('pending','successful') AND created_at >= NOW()-INTERVAL '24 hours'", [req.user.id]);
    const alreadyRequested = Number(dailyResult.rows[0]?.total || 0);
    if (alreadyRequested + Number(amount) > maxDailyWithdrawal) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Your rolling 24-hour withdrawal limit is Tk ' + maxDailyWithdrawal.toFixed(2) + '. Already requested: Tk ' + alreadyRequested.toFixed(2) + '.' });
    }

    const wallet = await client.query(
      'SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE',
      [req.user.id]
    );
    if (!wallet.rows[0] || Number(wallet.rows[0].balance) < Number(amount)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Insufficient available balance' });
    }

    const created = await client.query(
      "INSERT INTO payment_requests(user_id,kind,amount,status,idempotency_key) VALUES($1,'withdrawal',$2,'pending',$3) RETURNING *",
      [req.user.id, amount, key]
    );
    const updated = await client.query(
      'UPDATE wallets SET balance=balance-$1,reserved_balance=reserved_balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',
      [amount, req.user.id]
    );
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'withdrawal','reserve',$2,$3,$4,'pending','Withdrawal requested',$5)",
      [req.user.id, amount, updated.rows[0].balance, ref('WDR'), JSON.stringify({ paymentRequestId: created.rows[0].id })]
    );
    await client.query('COMMIT');
    void notifyAdmin({ event: 'New withdrawal request', amount: Number(amount), message: 'Withdrawal request for Tk ' + Number(amount).toFixed(2) + ' from ' + req.user.name + ' (' + req.user.identifier + '). Request ID: ' + created.rows[0].id }).catch(() => {});
    return res.status(201).json({
      message: 'Withdrawal request submitted for review',
      request: created.rows[0],
      availableBalance: updated.rows[0].balance
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ error: 'This idempotency key has already been used' });
    next(error);
  } finally {
    client?.release();
  }
});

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
