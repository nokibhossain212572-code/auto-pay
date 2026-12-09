package com.autopay.smsmanager;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

public class SmsReceiver extends BroadcastReceiver {
    private static final String TAG = "AutoPaySms";

    @Override public void onReceive(Context context, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
        SharedPreferences p = context.getSharedPreferences("settings", Context.MODE_PRIVATE);
        if (!p.getBoolean("listener_enabled", false) || TokenVault.get(context) == null) return;

        SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        if (messages == null || messages.length == 0) return;
        StringBuilder text = new StringBuilder();
        String origin = "";
        for (SmsMessage m : messages) {
            if (m == null) continue;
            if (origin.isEmpty() && m.getOriginatingAddress() != null) origin = m.getOriginatingAddress();
            text.append(m.getMessageBody()).append('\n');
        }
        String raw = text.toString().trim();
        String source = (origin + " " + raw).toLowerCase(Locale.ROOT);
        String provider = source.contains("nagad") ? "Nagad" : (source.contains("bkash") ? "bKash" :
            (source.contains("money received") && source.contains("sender:") && source.contains("txnid:") ? "Nagad" :
            (source.contains("you have received") && source.contains("trxid") ? "bKash" : "")));
        if (provider.isEmpty() || !isRelevant(raw)) return;

        String trx = transactionId(raw);
        if (trx.isEmpty()) {
            Log.w(TAG, "Incoming payment-looking SMS did not contain a transaction ID");
            return;
        }
        if (!SmsQueue.recordQueued(context, provider, raw, trx)) return;

        Data data = new Data.Builder().putString("provider", provider)
            .putString("raw_message", raw).putString("transaction_id", trx).build();
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED).build();
        OneTimeWorkRequest work = new OneTimeWorkRequest.Builder(SmsForwardWorker.class)
            .setInputData(data).setConstraints(constraints)
            .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(
            "mfs-sms-" + provider.toLowerCase(Locale.ROOT) + "-" + trx.toUpperCase(Locale.ROOT),
            ExistingWorkPolicy.KEEP, work);
    }

    private static String transactionId(String raw) {
        java.util.regex.Matcher m = java.util.regex.Pattern
            .compile("(?i)(?:TrxID|TxnID|Transaction\\s*ID)\\s*[: ]\\s*([A-Z0-9_-]{4,40})")
            .matcher(raw == null ? "" : raw);
        return m.find() ? m.group(1).toUpperCase(Locale.ROOT) : "";
    }

    private static boolean isRelevant(String value) {
        String x = value.toLowerCase(Locale.ROOT);
        if (x.contains("mobile recharge request received") || x.contains("recharge request")) return false;
        return x.contains("you have received") || x.contains("money received") || x.contains("cash in received");
    }
}
