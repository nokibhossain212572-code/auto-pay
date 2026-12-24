const { getEnv } = require('../runtime');

function notificationStatus() {
  return {
    telegram: Boolean(getEnv('TELEGRAM_BOT_TOKEN') && getEnv('TELEGRAM_CHAT_ID')),
    email: Boolean(getEnv('RESEND_API_KEY') && getEnv('ADMIN_ALERT_EMAIL') && getEnv('EMAIL_FROM'))
  };
}

async function sendTelegramMessage(text) {
  const token=getEnv('TELEGRAM_BOT_TOKEN'),chatId=getEnv('TELEGRAM_CHAT_ID');
  const response=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({chat_id:chatId,text,disable_web_page_preview:true})
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.ok!==true)throw new Error('Telegram delivery failed: '+String(data.description||response.status).slice(0,160));
}

async function sendEmailMessage(subject,text) {
  const key=getEnv('RESEND_API_KEY'),to=getEnv('ADMIN_ALERT_EMAIL'),from=getEnv('EMAIL_FROM');
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify({from,to:[to],subject:'AUTO PAY PRO · '+subject,text})
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error('Email delivery failed: '+String(data.message||response.status).slice(0,160));
}

async function sendTestNotification(channel,context={}) {
  const text='AUTO PAY PRO notification test. Admin: '+String(context.adminName||'Admin')+' ('+String(context.adminIdentifier||'')+'). Delivery integration is working.';
  const status=notificationStatus();
  if(channel==='telegram'){
    if(!status.telegram){const e=new Error('Telegram is not configured. Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as Cloudflare Worker secrets.');e.statusCode=503;throw e;}
    await sendTelegramMessage(text);return {message:'Telegram test delivered successfully.'};
  }
  if(channel==='email'){
    if(!status.email){const e=new Error('Email is not configured. Add RESEND_API_KEY, ADMIN_ALERT_EMAIL and EMAIL_FROM as Cloudflare Worker secrets.');e.statusCode=503;throw e;}
    await sendEmailMessage('Notification test',text);return {message:'Email test delivered successfully.'};
  }
  const e=new Error('Unsupported notification channel.');e.statusCode=400;throw e;
}

async function notifyAdmin({event,amount,message}) {
  const {pool}=require('../db');
  const q=await pool.query("SELECT content_key,enabled,payload FROM admin_content WHERE kind='notifications'");
  const prefs={};
  for(const row of q.rows)prefs[row.content_key]=Boolean(row.enabled&&row.payload?.enabled!==false);
  const status=notificationStatus(),value=Number(amount||0),highValue=value>=20000;
  const text=(highValue?'⚠️ HIGH VALUE · ':'')+String(event||'AUTO PAY PRO alert')+'\n'+String(message||'');
  const sendTelegram=prefs.telegramAlerts||(highValue&&prefs.highValueFlag);
  const sendEmail=prefs.adminEmailAlerts||(highValue&&prefs.highValueFlag);
  const jobs=[];
  if(sendTelegram&&status.telegram)jobs.push(sendTelegramMessage(text));
  if(sendEmail&&status.email)jobs.push(sendEmailMessage(String(event||'Account activity'),text));
  const results=await Promise.allSettled(jobs);
  for(const result of results)if(result.status==='rejected')throw result.reason;
  return {attempted:jobs.length,highValue};
}

module.exports={notificationStatus,sendTestNotification,notifyAdmin};
