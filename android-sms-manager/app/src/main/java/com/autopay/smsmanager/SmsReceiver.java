package com.autopay.smsmanager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;
public class SmsReceiver extends BroadcastReceiver {
    private static final String TAG="AutoPaySms";
    @Override public void onReceive(Context context,Intent intent){
        if(!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction()))return;
        SharedPreferences p=context.getSharedPreferences("settings",Context.MODE_PRIVATE);if(!p.getBoolean("listener_enabled",false))return;
        SmsMessage[] messages=Telephony.Sms.Intents.getMessagesFromIntent(intent);if(messages==null||messages.length==0)return;
        StringBuilder text=new StringBuilder();String origin="";
        for(SmsMessage m:messages){if(m==null)continue;if(origin.isEmpty()&&m.getOriginatingAddress()!=null)origin=m.getOriginatingAddress();text.append(m.getMessageBody()).append('\n');}
        final String raw=text.toString(),source=(origin+" "+raw).toLowerCase();
        // Sender IDs are often short codes and do not contain the brand name.
        // Recognize the distinct incoming-money templates as a fallback.
        final String provider=source.contains("nagad")?"Nagad":(source.contains("bkash")?"bKash":
            (source.contains("money received") && source.contains("sender:") && source.contains("txnid:")?"Nagad":
            (source.contains("you have received") && source.contains("trxid")?"bKash":"")));
        if(provider.isEmpty()||!isRelevant(raw))return;
        PendingResult pending=goAsync();new Thread(()->{try{SmsQueue.enqueue(context,provider,raw);SmsQueue.flush(context);}
            catch(Exception e){Log.w(TAG,"SMS relay queued for retry: "+e.getMessage());}finally{pending.finish();}},"sms-relay-upload").start();
    }
    private boolean isRelevant(String s){String x=s.toLowerCase();if(x.contains("mobile recharge request received")||x.contains("recharge request"))return false;
        return x.contains("you have received")||x.contains("money received")||x.contains("cash in received");}
}
