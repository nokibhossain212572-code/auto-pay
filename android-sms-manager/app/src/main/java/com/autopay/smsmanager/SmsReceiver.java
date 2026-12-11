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
        processIncoming(context, Telephony.Sms.Intents.getMessagesFromIntent(intent));
    }

    public static void processIncoming(Context context, SmsMessage[] messages) {
        SmsQueue.recordBroadcast(context);
        SharedPreferences p = context.getSharedPreferences("settings", Context.MODE_PRIVATE);
        if (!p.getBoolean("listener_enabled", false)) { SmsQueue.recordIgnored(context, "Listener বন্ধ"); return; }
        if (TokenVault.get(context) == null) { SmsQueue.recordIgnored(context, "ফোন Pair করা নেই"); return; }

        if (messages == null || messages.length == 0) { SmsQueue.recordIgnored(context, "SMS-এর PDU পাওয়া যায়নি"); return; }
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
            (isNagadTemplate(raw) ? "Nagad" : (isBkashTemplate(raw) ? "bKash" : "")));
        if (!isRelevant(raw)) { SmsQueue.recordIgnored(context, "এটি incoming money SMS নয়"); return; }
        if (provider.isEmpty()) { SmsQueue.recordIgnored(context, "bKash/Nagad format শনাক্ত হয়নি"); return; }

        String trx = transactionId(raw);
        if (trx.isEmpty()) {
            Log.w(TAG, "Incoming payment-looking SMS did not contain a transaction ID");
            SmsQueue.recordIgnored(context, "SMS-এ TrxID/TxnID পাওয়া যায়নি");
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
            "mfs-sms-serial-queue",
            ExistingWorkPolicy.APPEND_OR_REPLACE, work);
    }

    private static boolean isNagadTemplate(String raw) {
        String x = raw == null ? "" : raw.toLowerCase(Locale.ROOT);
        return (x.contains("money received") || x.contains("cash in received")) &&
            x.contains("amount") && x.contains("sender") && (x.contains("txnid") || x.contains("transaction id"));
    }

    private static boolean isBkashTemplate(String raw) {
        String x = raw == null ? "" : raw.toLowerCase(Locale.ROOT);
        return x.contains("you have received") && x.contains("tk") &&
            x.contains(" from ") && (x.contains("trxid") || x.contains("transaction id"));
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
