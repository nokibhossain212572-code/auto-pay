const router=require('express').Router(); const bcrypt=require('bcryptjs'); const jwt=require('jsonwebtoken'); const {z}=require('zod'); const {pool}=require('../db'); const {auth}=require('../middleware/auth'); const {getEnv}=require('../runtime');
const credentials=z.object({name:z.string().trim().min(2).max(100),identifier:z.string().trim().min(5).max(160),password:z.string().min(8).max(100)});
router.post('/register',async(req,res,next)=>{try{
 const v=credentials.parse(req.body),identifier=v.identifier.toLowerCase(),referralCode=String(req.body.ref||'').trim().toUpperCase().slice(0,32),hash=await bcrypt.hash(v.password,12),c=await pool.connect();
 try{await c.query('BEGIN');let referrerId=null;
 if(referralCode){const r=await c.query("SELECT id FROM users WHERE referral_code=$1 AND status='active' AND role='user' LIMIT 1",[referralCode]);if(r.rows[0])referrerId=r.rows[0].id;}
 const crypto=require('node:crypto'),ownCode='AP'+crypto.randomBytes(5).toString('hex').toUpperCase();let accountCode;
 for(let attempt=0;attempt<20;attempt++){accountCode=String(crypto.randomInt(100000,1000000));const exists=await c.query('SELECT 1 FROM users WHERE account_code=$1 LIMIT 1',[accountCode]);if(!exists.rows.length)break;if(attempt===19)throw new Error('Could not allocate account ID');}
 const u=await c.query("INSERT INTO users(name,identifier,password_hash,referral_code,referred_by,account_code) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,identifier,role,status,referral_code,account_code",[v.name,identifier,hash,ownCode,referrerId,accountCode]);
 await c.query('INSERT INTO wallets(user_id) VALUES($1)',[u.rows[0].id]);await c.query('COMMIT');res.status(201).json({message:'Account created. Please log in.',user:u.rows[0]});
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'This email or phone is already registered'});throw e;}finally{c.release();}
 }catch(e){next(e);}});
router.post('/login',async(req,res,next)=>{try{const identifier=String(req.body.identifier||'').trim().toLowerCase(),password=String(req.body.password||'');const q=await pool.query("SELECT id,name,identifier,role,status,password_hash,referral_code,account_code FROM users WHERE identifier=$1",[identifier]);const u=q.rows[0];if(!u||u.status!=='active'||!(await bcrypt.compare(password,u.password_hash)))return res.status(401).json({error:'Incorrect login details'});const seen=await pool.query('UPDATE users SET last_login_at=NOW() WHERE id=$1 RETURNING last_login_at',[u.id]);u.last_login_at=seen.rows[0]?.last_login_at||null;const token=jwt.sign({sub:u.id},getEnv('JWT_SECRET'),{expiresIn:getEnv('JWT_EXPIRES_IN')||'7d'});delete u.password_hash;res.json({token,user:u});}catch(e){next(e);}});
router.post('/admin-token-login',async(req,res,next)=>{try{const configured=getEnv('ADMIN_LOGIN_TOKEN');if(!configured||String(configured).length<32)return res.status(503).json({error:'Admin token login is not configured'});const supplied=String(req.body.token||'');if(!supplied||supplied.length>512)return res.status(401).json({error:'Invalid admin token'});const crypto=require('node:crypto');const expectedHash=crypto.createHash('sha256').update(String(configured)).digest();const suppliedHash=crypto.createHash('sha256').update(supplied).digest();if(!crypto.timingSafeEqual(expectedHash,suppliedHash))return res.status(401).json({error:'Invalid admin token'});const q=await pool.query("SELECT id,name,identifier,role,status,account_code FROM users WHERE role='admin' AND status='active' ORDER BY id ASC LIMIT 1");const u=q.rows[0];if(!u)return res.status(503).json({error:'No active admin account exists'});const token=jwt.sign({sub:u.id},getEnv('JWT_SECRET'),{expiresIn:getEnv('JWT_EXPIRES_IN')||'7d'});res.json({token,user:u});}catch(e){next(e);}});
router.get('/me',auth,(req,res)=>res.json({user:req.user}));
router.post('/change-password',auth,async(req,res,next)=>{try{
 const schema=z.object({currentPassword:z.string().min(1).max(100),newPassword:z.string().min(6).max(100)}),v=schema.parse(req.body);
 const q=await pool.query("SELECT password_hash FROM users WHERE id=$1 AND status='active' LIMIT 1",[req.user.id]),row=q.rows[0];
 if(!row||!(await bcrypt.compare(v.currentPassword,row.password_hash)))return res.status(400).json({error:'Current password is incorrect'});
 if(await bcrypt.compare(v.newPassword,row.password_hash))return res.status(400).json({error:'New password must be different from the current password'});
 const hash=await bcrypt.hash(v.newPassword,12);await pool.query('UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2',[hash,req.user.id]);
 res.set('Cache-Control','no-store');res.json({ok:true,message:'Password changed successfully'});
}catch(e){next(e);}});
module.exports=router;
