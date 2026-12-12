package com.autopay.smsmanager;

import android.content.BroadcastReceiver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;

public class SmsDeliverReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_DELIVER_ACTION.equals(intent.getAction())) return;
        SmsMessage[] parts = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        if (parts == null || parts.length == 0) return;
        SmsReceiver.processIncoming(context, parts, goAsync());
        StringBuilder body = new StringBuilder();
        String address = "";
        long timestamp = System.currentTimeMillis();
        for (SmsMessage part : parts) {
            if (part == null) continue;
            if (address.isEmpty() && part.getOriginatingAddress() != null) address = part.getOriginatingAddress();
            body.append(part.getMessageBody());
            timestamp = part.getTimestampMillis();
        }
        if (address.isEmpty() || body.length() == 0) return;
        ContentValues values = new ContentValues();
        values.put(Telephony.Sms.ADDRESS, address);
        values.put(Telephony.Sms.BODY, body.toString());
        values.put(Telephony.Sms.DATE, timestamp);
        values.put(Telephony.Sms.READ, 0);
        values.put(Telephony.Sms.SEEN, 0);
        values.put(Telephony.Sms.TYPE, Telephony.Sms.MESSAGE_TYPE_INBOX);
        try {
            context.getContentResolver().insert(Telephony.Sms.Inbox.CONTENT_URI, values);
        } catch (Exception e) {
            Log.e("AutoPaySms", "Could not save delivered SMS to system inbox", e);
        }
        SmsNotification.show(context, address, body.toString(), timestamp);
    }
}
