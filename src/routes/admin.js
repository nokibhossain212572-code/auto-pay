const router=require('express').Router();const {pool}=require('../db');const {auth,admin}=require('../middleware/auth');const {money,ref}=require('../utils');const servcul=require('../services/servcul');const {notificationStatus,sendTestNotification}=require('../services/notifications');
router.use(auth,admin);
router.use((req,res,next)=>{res.on('finish',()=>{pool.query("INSERT INTO audit_logs(actor_user_id,action,details,ip_address) VALUES($1,'admin_api_request',$2,$3)",[req.user?.id||null,JSON.stringify({method:req.method,path:req.path,status:res.statusCode}),req.ip]).catch(()=>{});});next();});
router.post('/users',async(req,res,next)=>{const c=await pool.connect();try{
 const name=String(req.body.name||'').trim(),identifier=String(req.body.identifier||'').trim().toLowerCase(),password=String(req.body.password||''),openingBalance=Number(req.body.openingBalance??0);
 if(name.length<2||name.length>100||identifier.length<5||identifier.length>160||password.length<8||password.length>100)return res.status(400).json({error:'Name, identifier, and password (8+ characters) are required'});
 if(!Number.isFinite(openingBalance)||openingBalance<0||openingBalance>100000000||Math.round(openingBalance*100)!==openingBalance*100)return res.status(400).json({error:'Opening balance must be a valid amount between 0 and 100,000,000'});
 const bcrypt=require('bcryptjs'),crypto=require('node:crypto'),hash=await bcrypt.hash(password,12),referralCode='AP'+crypto.randomBytes(5).toString('hex').toUpperCase();await c.query('BEGIN');
 const u=await c.query("INSERT INTO users(name,identifier,password_hash,role,status,referral_code) VALUES($1,$2,$3,'user','active',$4) RETURNING id,name,identifier,role,status,referral_code,created_at",[name,identifier,hash,referralCode]);
 await c.query('INSERT INTO wallets(user_id) VALUES($1)',[u.rows[0].id]);
 if(openingBalance>0){const w=await c.query('UPDATE wallets SET balance=$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[openingBalance,u.rows[0].id]);await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'adjustment','credit',$2,$3,$4,'successful','Opening balance set by admin',$5)",[u.rows[0].id,openingBalance,w.rows[0].balance,ref('OPEN'),JSON.stringify({adminId:req.user.id,openingBalance:true})]);}
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'admin_user_created',$2,$3,$4)",[req.user.id,u.rows[0].id,JSON.stringify({identifier,openingBalance}),req.ip]);
 await c.query('COMMIT');res.status(201).json({user:u.rows[0],openingBalance});
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'Identifier already exists'});next(e);}finally{c.release();}});
router.get('/users',async(req,res,next)=>{try{const q=await pool.query(`SELECT u.id,u.name,u.identifier,u.role,u.status,u.referral_code,u.servcul_user_id,u.created_at,u.last_login_at,CASE WHEN u.last_login_at >= NOW() - INTERVAL '7 days' THEN 'active' ELSE 'inactive' END AS activity_status,w.balance,w.reserved_balance FROM users u JOIN wallets w ON w.user_id=u.id ORDER BY u.created_at DESC LIMIT 5000`);res.json({users:q.rows});}catch(e){next(e);}});
router.get('/add-balance-requests',async(req,res,next)=>{try{
 const q=await pool.query("SELECT r.id,r.user_id,u.name,u.identifier,r.payment_method,r.sender_number,r.requested_amount,r.amount,r.status,r.created_at,r.expires_at,r.transaction_id,e.id AS sms_event_id,e.transaction_id AS sms_transaction_id,e.amount AS sms_amount,e.status AS sms_status,e.received_at AS sms_received_at,e.review_note FROM add_balance_requests r JOIN users u ON u.id=r.user_id LEFT JOIN LATERAL (SELECT id,transaction_id,amount,status,received_at,review_note FROM sms_bridge_events WHERE request_id=r.id ORDER BY received_at DESC LIMIT 1) e ON TRUE ORDER BY r.created_at DESC LIMIT 500");
 res.json({requests:q.rows});
}catch(e){next(e);}});
router.get('/requests',async(req,res,next)=>{try{const q=await pool.query('SELECT p.*,u.name,u.identifier,u.servcul_user_id FROM payment_requests p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 500');res.json({requests:q.rows});}catch(e){next(e);}});
router.get('/servcul/operations',async(req,res,next)=>{try{const q=await pool.query("SELECT id,user_id,operation,player_id,amount,status,provider_response,created_at,updated_at FROM servcul_operations WHERE status IN ('unknown','credit_pending') OR (status='processing' AND updated_at < NOW() - INTERVAL '2 minutes') ORDER BY updated_at ASC LIMIT 200");res.json({operations:q.rows});}catch(e){next(e);}});
router.post('/servcul/operations/:id/reconcile',async(req,res,next)=>{let c;try{c=await pool.connect();const outcome=req.body.outcome;if(!['successful','rejected'].includes(outcome))return res.status(400).json({error:'outcome must be successful or rejected'});await c.query('BEGIN');const q=await c.query('SELECT * FROM servcul_operations WHERE id=$1 FOR UPDATE',[req.params.id]);const op=q.rows[0];if(!op||!(op.status==='unknown'||op.status==='credit_pending'||(op.status==='processing'&&Date.now()-new Date(op.updated_at).getTime()>120000))){await c.query('ROLLBACK');return res.status(409).json({error:'Only unknown, credit-pending, or stale processing operations can be reconciled'});}let walletBalance=null;let reconciledAmount=op.amount;if(op.operation==='deposit'){const w=await c.query('SELECT balance,reserved_balance FROM wallets WHERE user_id=$1 FOR UPDATE',[op.user_id]);if(!w.rows[0]||Number(w.rows[0].reserved_balance)<Number(op.amount))throw new Error('Reserved balance mismatch; do not reconcile automatically');if(outcome==='successful'){const b=await c.query('UPDATE wallets SET reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[op.amount,op.user_id]);walletBalance=b.rows[0].balance;await c.query("UPDATE wallet_transactions SET status='successful',description='Servcul deposit manually reconciled as successful' WHERE user_id=$1 AND metadata->>'operationId'=$2",[op.user_id,op.id]);}else{const b=await c.query('UPDATE wallets SET balance=balance+$1,reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[op.amount,op.user_id]);walletBalance=b.rows[0].balance;await c.query("UPDATE wallet_transactions SET status='reversed',description='Servcul deposit manually reconciled as rejected' WHERE user_id=$1 AND metadata->>'operationId'=$2",[op.user_id,op.id]);await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'refund','release',$2,$3,$4,'successful','Unknown Servcul deposit reserve released after provider rejection',$5)",[op.user_id,op.amount,walletBalance,ref('REL'),JSON.stringify({operationId:op.id,adminId:req.user.id})]);}}else if(op.operation==='payout'){if(outcome==='successful'){reconciledAmount=money(req.body.amount);const b=await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[reconciledAmount,op.user_id]);if(!b.rows[0])throw new Error('Wallet not found');walletBalance=b.rows[0].balance;await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful','Servcul payout manually reconciled as successful',$5)",[op.user_id,reconciledAmount,walletBalance,ref('PAY'),JSON.stringify({operationId:op.id,adminId:req.user.id})]);}}await c.query("UPDATE servcul_operations SET amount=$1,status=CASE WHEN $2='rejected' THEN 'failed' ELSE $2 END,provider_response=provider_response || $3::jsonb,updated_at=NOW() WHERE id=$4",[reconciledAmount,outcome,JSON.stringify({manualReconciliation:{adminId:req.user.id,outcome,note:String(req.body.note||'').slice(0,500),at:new Date().toISOString()}}),op.id]);await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'servcul_operation_reconciled',$2,$3,$4)",[req.user.id,op.user_id,JSON.stringify({operationId:op.id,operation:op.operation,outcome,amount:reconciledAmount,note:req.body.note||''}),req.ip]);await c.query('COMMIT');res.json({message:'Servcul operation reconciled',status:outcome,balance:walletBalance});}catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});next(e);}finally{c?.release();}});
router.get('/servcul/balance',async(req,res,next)=>{try{res.json(await servcul.balance());}catch(e){next(e);}});


router.post('/requests/:id/complete-cashout',async(req,res,next)=>{const c=await pool.connect();try{
 const payoutReference=String(req.body.payoutReference||'').trim(),method=String(req.body.paymentMethod||'').toLowerCase(),verified=req.body.verified===true,note=String(req.body.note||'').slice(0,500);
 if(!verified||payoutReference.length<4||payoutReference.length>120||!['bkash','nagad'].includes(method))return res.status(400).json({error:'Confirm payout and provide valid bKash/Nagad reference'});
 await c.query('BEGIN');const q=await c.query("SELECT * FROM payment_requests WHERE id=$1 AND kind='withdrawal' AND provider_response->>'cashOut'='true' FOR UPDATE",[req.params.id]),r=q.rows[0];
 if(!r||r.status!=='pending'){await c.query('ROLLBACK');return res.status(409).json({error:'Pending Cash Out not found'});}
 const dup=await c.query("SELECT id FROM payment_requests WHERE external_reference=$1 AND status='successful' AND id<>$2 LIMIT 1",[payoutReference,r.id]);if(dup.rows[0]){await c.query('ROLLBACK');return res.status(409).json({error:'Payout reference already used'});}
 const w=await c.query('UPDATE wallets SET reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance',[r.amount,r.user_id]);if(!w.rows[0])throw new Error('Reserved balance mismatch');
 await c.query("UPDATE payment_requests SET status='successful',external_reference=$1,admin_note=$2,provider_response=provider_response || $3::jsonb,updated_at=NOW() WHERE id=$4",[payoutReference,note,JSON.stringify({manualPayout:true,paymentMethod:method,payoutReference,adminId:req.user.id}),r.id]);
 await c.query("UPDATE wallet_transactions SET status='successful',description='Cash Out manually paid and confirmed' WHERE user_id=$1 AND metadata->>'paymentRequestId'=$2 AND direction='reserve'",[r.user_id,r.id]);
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'cashout_manually_paid',$2,$3,$4)",[req.user.id,r.user_id,JSON.stringify({requestId:r.id,amount:r.amount,method,payoutReference,note}),req.ip]);
 await c.query('COMMIT');res.json({message:'Cash Out marked paid',balance:w.rows[0].balance});
 }catch(e){await c.query('ROLLBACK').catch(()=>{});next(e);}finally{c.release();}});
router.post('/requests/:id/reject-cashout',async(req,res,next)=>{const c=await pool.connect();try{
 await c.query('BEGIN');const q=await c.query("SELECT * FROM payment_requests WHERE id=$1 AND kind='withdrawal' AND provider_response->>'cashOut'='true' FOR UPDATE",[req.params.id]),r=q.rows[0];
 if(!r||r.status!=='pending'){await c.query('ROLLBACK');return res.status(409).json({error:'Pending Cash Out not found'});}
 const w=await c.query('UPDATE wallets SET balance=balance+$1,reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance',[r.amount,r.user_id]);if(!w.rows[0])throw new Error('Reserved balance mismatch');
 const note=String(req.body.note||'Rejected by admin').slice(0,500);
 await c.query("UPDATE payment_requests SET status='rejected',admin_note=$1,updated_at=NOW() WHERE id=$2",[note,r.id]);
 await c.query("UPDATE wallet_transactions SET status='reversed',description='Cash Out rejected; funds released' WHERE user_id=$1 AND metadata->>'paymentRequestId'=$2",[r.user_id,r.id]);
 await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'refund','release',$2,$3,$4,'successful','Cash Out funds released after rejection',$5)",[r.user_id,r.amount,w.rows[0].balance,ref('CREF'),JSON.stringify({paymentRequestId:r.id,cashOut:true})]);
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'cashout_rejected',$2,$3,$4)",[req.user.id,r.user_id,JSON.stringify({requestId:r.id,note}),req.ip]);
 await c.query('COMMIT');res.json({message:'Cash Out rejected and funds released',balance:w.rows[0].balance});
 }catch(e){await c.query('ROLLBACK').catch(()=>{});next(e);}finally{c.release();}});
router.post('/requests/:id/approve-deposit',async(req,res,next)=>{const c=await pool.connect();try{
 const providerReference=String(req.body.providerReference||'').trim(),paymentMethod=String(req.body.paymentMethod||'').toLowerCase(),verified=req.body.verified===true,note=String(req.body.note||'').slice(0,500);
 if(!verified||providerReference.length<4||providerReference.length>120||!['bkash','nagad','rocket','bank'].includes(paymentMethod))return res.status(400).json({error:'Explicit verification, a valid provider reference, and payment method are required'});
 await c.query('BEGIN');
 const q=await c.query("SELECT * FROM payment_requests WHERE id=$1 AND kind='deposit' FOR UPDATE",[req.params.id]),r=q.rows[0];
 if(!r||r.status!=='pending'){await c.query('ROLLBACK');return res.status(409).json({error:'Pending deposit request not found'});}
 const duplicate=await c.query("SELECT id FROM payment_requests WHERE external_reference=$1 AND status='successful' AND id<>$2 LIMIT 1",[providerReference,r.id]);
 if(duplicate.rows[0]){await c.query('ROLLBACK');return res.status(409).json({error:'This provider reference was already used'});}
 const w=await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[r.amount,r.user_id]);
 if(!w.rows[0])throw new Error('Wallet not found');
 await c.query("UPDATE payment_requests SET status='successful',external_reference=$1,admin_note=$2,provider_response=$3,updated_at=NOW() WHERE id=$4",[providerReference,note,JSON.stringify({manualVerification:true,paymentMethod,providerReference,adminId:req.user.id}),r.id]);
 await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'deposit','credit',$2,$3,$4,'successful','Manually verified deposit approved',$5)",[r.user_id,r.amount,w.rows[0].balance,ref('DEP'),JSON.stringify({paymentRequestId:r.id,paymentMethod,providerReference,adminId:req.user.id})]);
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'deposit_manually_approved',$2,$3,$4)",[req.user.id,r.user_id,JSON.stringify({requestId:r.id,amount:r.amount,paymentMethod,providerReference,note}),req.ip]);
 await c.query('COMMIT');res.json({message:'Verified deposit approved and wallet credited',balance:w.rows[0].balance});
 }catch(e){await c.query('ROLLBACK');next(e);}finally{c.release();}});
router.post('/requests/:id/complete-withdrawal',async(req,res,next)=>{const c=await pool.connect();try{
 const payoutReference=String(req.body.payoutReference||'').trim(),paymentMethod=String(req.body.paymentMethod||'').toLowerCase(),verified=req.body.verified===true,note=String(req.body.note||'').slice(0,500);
 if(!verified||payoutReference.length<4||payoutReference.length>120||!['bkash','nagad','rocket','bank'].includes(paymentMethod))return res.status(400).json({error:'Confirm the payout was sent, and provide its reference and method'});
 await c.query('BEGIN');
 const q=await c.query("SELECT * FROM payment_requests WHERE id=$1 AND kind='withdrawal' FOR UPDATE",[req.params.id]),r=q.rows[0];
 if(!r||r.status!=='pending'){await c.query('ROLLBACK');return res.status(409).json({error:'Pending withdrawal request not found'});}
 const duplicate=await c.query("SELECT id FROM payment_requests WHERE external_reference=$1 AND status='successful' AND id<>$2 LIMIT 1",[payoutReference,r.id]);
 if(duplicate.rows[0]){await c.query('ROLLBACK');return res.status(409).json({error:'This payout reference was already used'});}
 const w=await c.query('UPDATE wallets SET reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance,reserved_balance',[r.amount,r.user_id]);
 if(!w.rows[0])throw new Error('Reserved wallet balance mismatch');
 await c.query("UPDATE payment_requests SET status='successful',external_reference=$1,admin_note=$2,provider_response=$3,updated_at=NOW() WHERE id=$4",[payoutReference,note,JSON.stringify({manualPayout:true,paymentMethod,payoutReference,adminId:req.user.id}),r.id]);
 await c.query("UPDATE wallet_transactions SET status='successful',description='Withdrawal manually paid and confirmed' WHERE user_id=$1 AND metadata->>'paymentRequestId'=$2 AND direction='reserve'",[r.user_id,r.id]);
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'withdrawal_manually_paid',$2,$3,$4)",[req.user.id,r.user_id,JSON.stringify({requestId:r.id,amount:r.amount,paymentMethod,payoutReference,note}),req.ip]);
 await c.query('COMMIT');res.json({message:'Withdrawal marked paid; reserved funds released',balance:w.rows[0].balance});
 }catch(e){await c.query('ROLLBACK');next(e);}finally{c.release();}});

router.post('/requests/:id/approve-withdrawal', (_req,res)=>res.status(503).json({error:'bKash/Nagad payout gateway is not integrated. This request cannot be marked paid. Reject it to release reserved funds, or keep it pending until a real payout integration is configured.'}));
router.post('/requests/:id/reject-withdrawal',async(req,res,next)=>{const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query("SELECT * FROM payment_requests WHERE id=$1 AND kind='withdrawal' FOR UPDATE",[req.params.id]);const r=q.rows[0];if(!r||r.status!=='pending'){await c.query('ROLLBACK');return res.status(404).json({error:'Pending withdrawal not found'});}const w=await c.query('UPDATE wallets SET balance=balance+$1,reserved_balance=reserved_balance-$1,updated_at=NOW() WHERE user_id=$2 AND reserved_balance >= $1 RETURNING balance',[r.amount,r.user_id]);if(!w.rows[0])throw new Error('Reserved wallet balance mismatch');await c.query("UPDATE payment_requests SET status='rejected',admin_note=$1,updated_at=NOW() WHERE id=$2",[String(req.body.note||'Rejected by admin').slice(0,500),r.id]);await c.query("UPDATE wallet_transactions SET status='reversed',description='Withdrawal rejected; funds released' WHERE user_id=$1 AND metadata->>'paymentRequestId'=$2",[r.user_id,r.id]);await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'refund','release',$2,$3,$4,'successful','Withdrawal funds released',$5)",[r.user_id,r.amount,w.rows[0].balance,ref('REL'),JSON.stringify({paymentRequestId:r.id})]);await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'withdrawal_rejected',$2,$3,$4)",[req.user.id,r.user_id,JSON.stringify({requestId:r.id,note:req.body.note||''}),req.ip]);await c.query('COMMIT');res.json({message:'Withdrawal rejected and funds released',balance:w.rows[0].balance});}catch(e){await c.query('ROLLBACK');next(e);}finally{c.release();}});
router.post('/users/:id/status',async(req,res,next)=>{try{const status=req.body.status;if(!['active','blocked'].includes(status))return res.status(400).json({error:'status must be active or blocked'});const q=await pool.query('UPDATE users SET status=$1,updated_at=NOW() WHERE id=$2 AND role<>\'admin\' RETURNING id,status',[status,req.params.id]);if(!q.rows[0])return res.status(404).json({error:'User not found'});await pool.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'user_status_changed',$2,$3,$4)",[req.user.id,`user_status_${status}`,req.params.id,JSON.stringify({status}),req.ip]);res.json({user:q.rows[0]});}catch(e){next(e);}});
router.post('/users/:id/adjust',async(req,res,next)=>{const c=await pool.connect();try{const amount=money(req.body.amount);const direction=req.body.direction;if(!['credit','debit'].includes(direction))return res.status(400).json({error:'direction must be credit or debit'});await c.query('BEGIN');const w=await c.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE',[req.params.id]);if(!w.rows[0]){await c.query('ROLLBACK');return res.status(404).json({error:'Wallet not found'});}if(direction==='debit'&&Number(w.rows[0].balance)<Number(amount)){await c.query('ROLLBACK');return res.status(400).json({error:'Insufficient balance'});}const delta=direction==='credit'?amount:`-${amount}`;const b=await c.query('UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE user_id=$2 RETURNING balance',[delta,req.params.id]);await c.query("INSERT INTO wallet_transactions(user_id,type,direction,amount,balance_after,reference,status,description,metadata) VALUES($1,'adjustment',$2,$3,$4,$5,'successful',$6,$7)",[req.params.id,direction,amount,b.rows[0].balance,ref('ADJ'),String(req.body.note||'Admin adjustment').slice(0,500),JSON.stringify({adminId:req.user.id})]);await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'wallet_adjustment',$2,$3,$4)",[req.user.id,req.params.id,JSON.stringify({direction,amount,note:req.body.note||''}),req.ip]);await c.query('COMMIT');res.json({balance:b.rows[0].balance});}catch(e){await c.query('ROLLBACK');next(e);}finally{c.release();}});

router.get('/dashboard',async(req,res,next)=>{try{
 const days=Math.min(Math.max(Number(req.query.days)||30,1),365);
 const [users,balances,requests,tx,ops]=await Promise.all([
 pool.query("SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE status='active')::int active,COUNT(*) FILTER(WHERE status='blocked')::int blocked FROM users WHERE role='user'"),
 pool.query("SELECT COALESCE(SUM(balance),0) balance,COALESCE(SUM(reserved_balance),0) reserved FROM wallets"),
 pool.query("SELECT (COUNT(*) FILTER(WHERE kind='deposit' AND status='pending') + (SELECT COUNT(*) FROM add_balance_requests WHERE status='pending'))::int deposits,COUNT(*) FILTER(WHERE kind='withdrawal' AND status='pending')::int withdrawals,(SELECT COUNT(*) FROM sms_bridge_events WHERE status='matched_pending_review')::int AS addBalanceReview FROM payment_requests"),
 pool.query("SELECT COUNT(*)::int count,COALESCE(SUM(amount) FILTER(WHERE direction='credit' AND status='successful'),0) credits,COALESCE(SUM(amount) FILTER(WHERE direction='debit' AND status='successful'),0) debits FROM wallet_transactions WHERE created_at>=NOW()-($1::text||' days')::interval",[days]),
 pool.query("SELECT COUNT(*)::int count FROM servcul_operations WHERE status IN ('unknown','processing')")
 ]);
 res.json({periodDays:days,users:users.rows[0],wallets:balances.rows[0],pending:requests.rows[0],transactions:tx.rows[0],transactions30d:tx.rows[0],unresolvedOperations:ops.rows[0].count});
}catch(e){next(e);}});
router.get('/transactions',async(req,res,next)=>{try{
 const userId=String(req.query.user_id||'').trim();
 const limit=Math.min(Math.max(Number(req.query.limit)||200,1),500);
 const q=userId
  ? await pool.query("SELECT t.id,t.user_id,u.name,u.identifier,t.type,t.direction,t.amount,t.balance_after,t.reference,t.status,t.description,t.metadata,t.created_at FROM wallet_transactions t JOIN users u ON u.id=t.user_id WHERE t.user_id::text=$1 ORDER BY t.created_at DESC LIMIT $2",[userId,limit])
  : await pool.query("SELECT t.id,t.user_id,u.name,u.identifier,t.type,t.direction,t.amount,t.balance_after,t.reference,t.status,t.description,t.metadata,t.created_at FROM wallet_transactions t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT $1",[limit]);
 res.json({transactions:q.rows});
}catch(e){next(e);}});
router.get('/audit-logs',async(req,res,next)=>{try{
 const limit=Math.min(Math.max(Number(req.query.limit)||200,1),500);
 const q=await pool.query("SELECT a.id,a.action,a.details,a.ip_address,a.created_at,actor.name actor_name,actor.identifier actor_identifier,target.name target_name,target.identifier target_identifier FROM audit_logs a LEFT JOIN users actor ON actor.id=a.actor_user_id LEFT JOIN users target ON target.id=a.target_user_id ORDER BY a.created_at DESC LIMIT $1",[limit]);
 res.json({logs:q.rows});
}catch(e){next(e);}});
router.post('/admins',async(req,res,next)=>{const c=await pool.connect();try{
 const name=String(req.body.name||'').trim(),identifier=String(req.body.identifier||'').trim().toLowerCase(),password=String(req.body.password||'');
 if(name.length<2||name.length>100||identifier.length<5||identifier.length>160||password.length<12||password.length>100)return res.status(400).json({error:'Name, identifier, and a password of at least 12 characters are required'});
 const bcrypt=require('bcryptjs'),hash=await bcrypt.hash(password,12);await c.query('BEGIN');
 const u=await c.query("INSERT INTO users(name,identifier,password_hash,role,status) VALUES($1,$2,$3,'admin','active') RETURNING id,name,identifier,role,status,created_at",[name,identifier,hash]);
 await c.query('INSERT INTO wallets(user_id) VALUES($1)',[u.rows[0].id]);
 await c.query("INSERT INTO audit_logs(actor_user_id,action,target_user_id,details,ip_address) VALUES($1,'admin_created',$2,$3,$4)",[req.user.id,u.rows[0].id,JSON.stringify({identifier}),req.ip]);
 await c.query('COMMIT');res.status(201).json({admin:u.rows[0]});
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'Identifier already exists'});next(e);}finally{c.release();}});
// Duplicate /admins handler removed; the primary handler also creates the admin wallet.
router.post('/admins/:id/status',async(req,res,next)=>{const c=await pool.connect();try{
 const status=String(req.body.status||'');if(!['active','blocked'].includes(status))return res.status(400).json({error:'Status must be active or blocked'});
 if(String(req.params.id)===String(req.user.id))return res.status(400).json({error:'You cannot change your own admin status'});
 await c.query('BEGIN');
 const rows=await c.query("SELECT id,status FROM users WHERE role='admin' FOR UPDATE");
 const target=rows.rows.find(x=>String(x.id)===String(req.params.id));
 if(!target){await c.query('ROLLBACK');return res.status(404).json({error:'Admin account not found'});}
 if(status==='blocked'&&target.status==='active'&&rows.rows.filter(x=>x.status==='active').length<=1){await c.query('ROLLBACK');return res.status(409).json({error:'The last active admin cannot be deactivated'});}
 const q=await c.query("UPDATE users SET status=$1,updated_at=NOW() WHERE id=$2 AND role='admin' RETURNING id,name,identifier,status",[status,req.params.id]);
 await c.query("INSERT INTO audit_logs(actor_user_id,target_user_id,action,details,ip_address) VALUES($1,$2,'admin_status_changed',$3,$4)",[req.user.id,req.params.id,JSON.stringify({status}),req.ip]);
 await c.query('COMMIT');res.json({admin:q.rows[0]});
 }catch(e){await c.query('ROLLBACK').catch(()=>{});next(e);}finally{c.release();}});
router.get('/admins',async(req,res,next)=>{try{
 const q=await pool.query("SELECT id,name,identifier,status,created_at FROM users WHERE role='admin' ORDER BY created_at ASC");
 res.json({admins:q.rows});
}catch(e){next(e);}});
router.get('/content',async(req,res,next)=>{try{
 const q=await pool.query("SELECT kind,content_key,payload,enabled,sort_order,updated_at FROM admin_content ORDER BY kind,sort_order,updated_at DESC");
 const content={};for(const row of q.rows){(content[row.kind]??=[]).push(row);}
 res.json({content});
}catch(e){next(e);}});
router.put('/content/:kind/:key',async(req,res,next)=>{try{
 const kind=String(req.params.kind),key=String(req.params.key);
 if(!['app_settings','payment_methods','notices','banners','features','notifications'].includes(kind))return res.status(400).json({error:'Unsupported content category'});
 if(!/^[a-zA-Z0-9_-]{1,80}$/.test(key))return res.status(400).json({error:'Invalid content key'});
 const payload=req.body.payload??{};if(!payload||typeof payload!=='object'||Array.isArray(payload)||JSON.stringify(payload).length>12000)return res.status(400).json({error:'Invalid content payload'});
 const enabled=req.body.enabled!==false,sort=Math.max(-10000,Math.min(10000,Number(req.body.sort_order)||0));
 const q=await pool.query("INSERT INTO admin_content(kind,content_key,payload,enabled,sort_order,updated_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(kind,content_key) DO UPDATE SET payload=EXCLUDED.payload,enabled=EXCLUDED.enabled,sort_order=EXCLUDED.sort_order,updated_by=EXCLUDED.updated_by,updated_at=NOW() RETURNING *",[kind,key,JSON.stringify(payload),enabled,sort,req.user.id]);
 await pool.query("INSERT INTO audit_logs(actor_user_id,action,details,ip_address) VALUES($1,'admin_content_updated',$2,$3)",[req.user.id,JSON.stringify({kind,key,enabled}),req.ip]);
 res.json({item:q.rows[0]});
}catch(e){next(e);}});
router.delete('/content/:kind/:key',async(req,res,next)=>{try{
 const q=await pool.query("DELETE FROM admin_content WHERE kind=$1 AND content_key=$2 RETURNING kind,content_key",[req.params.kind,req.params.key]);
 if(!q.rowCount)return res.status(404).json({error:'Content item not found'});
 await pool.query("INSERT INTO audit_logs(actor_user_id,action,details,ip_address) VALUES($1,'admin_content_deleted',$2,$3)",[req.user.id,JSON.stringify(q.rows[0]),req.ip]);
 res.json({deleted:true});
}catch(e){next(e);}});
router.get('/notifications',async(req,res,next)=>{try{
 const [requests,addBalanceRequests,smsEvents,operations]=await Promise.all([
  pool.query("SELECT p.id,p.kind,p.amount,p.status,p.created_at,u.name,u.identifier FROM payment_requests p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 50"),
  pool.query("SELECT r.id,r.payment_method,r.sender_number,r.requested_amount,r.amount,r.status,r.created_at,r.expires_at,r.transaction_id,u.name,u.identifier FROM add_balance_requests r JOIN users u ON u.id=r.user_id ORDER BY r.created_at DESC LIMIT 50"),
  pool.query("SELECT e.id,e.payment_method,e.transaction_id,e.sender_number,e.amount,e.status,e.received_at,u.name AS user_name,u.identifier AS user_identifier FROM sms_bridge_events e LEFT JOIN add_balance_requests r ON r.id=e.request_id LEFT JOIN users u ON u.id=r.user_id ORDER BY e.received_at DESC LIMIT 50"),
  pool.query("SELECT id,operation,player_id,amount,status,updated_at FROM servcul_operations ORDER BY updated_at DESC LIMIT 30")
 ]);
 res.json({requests:requests.rows,addBalanceRequests:addBalanceRequests.rows,smsEvents:smsEvents.rows,operations:operations.rows,channels:notificationStatus()});
}catch(e){next(e);}});
router.post('/notifications/test',async(req,res,next)=>{try{
 const channel=String(req.body.channel||'').toLowerCase();
 if(!['telegram','email'].includes(channel))return res.status(400).json({error:'channel must be telegram or email'});
 const result=await sendTestNotification(channel,{adminName:req.user.name,adminIdentifier:req.user.identifier});
 res.json({ok:true,channel,message:result.message});
}catch(e){res.status(e.statusCode||503).json({error:e.message||'Notification delivery failed'});}});
router.get('/reports',async(req,res,next)=>{try{
 const days=Math.min(Math.max(Number(req.query.days)||30,7),365);
 const q=await pool.query("SELECT DATE(created_at) day,COUNT(*)::int transactions,COALESCE(SUM(amount) FILTER(WHERE direction='credit' AND status='successful'),0) credits,COALESCE(SUM(amount) FILTER(WHERE direction='debit' AND status='successful'),0) debits FROM wallet_transactions WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY DATE(created_at) ORDER BY day",[days]);
 const totals=await pool.query("SELECT type,direction,status,COUNT(*)::int count,COALESCE(SUM(amount),0) amount FROM wallet_transactions WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY type,direction,status ORDER BY type,direction,status",[days]);
 res.json({days,daily:q.rows,totals:totals.rows});
}catch(e){next(e);}});


router.put('/profile',async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim(),identifier=String(req.body.identifier||'').trim().toLowerCase();
 if(name.length<2||name.length>100||identifier.length<5||identifier.length>160)return res.status(400).json({error:'A valid name and email/phone identifier are required'});
 const q=await pool.query("UPDATE users SET name=$1,identifier=$2,updated_at=NOW() WHERE id=$3 AND role='admin' RETURNING id,name,identifier,role,status",[name,identifier,req.user.id]);
 if(!q.rows[0])return res.status(404).json({error:'Admin account not found'});
 await pool.query("INSERT INTO audit_logs(actor_user_id,action,details,ip_address) VALUES($1,'admin_profile_updated',$2,$3)",[req.user.id,JSON.stringify({name,identifier}),req.ip]);
 res.json({user:q.rows[0]});
}catch(e){if(e.code==='23505')return res.status(409).json({error:'This identifier is already in use'});next(e);}});
module.exports=router;
