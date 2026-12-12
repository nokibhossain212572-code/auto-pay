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
        if (messages == null || messages.length == 0) {
            SmsQueue.recordIgnored(context, "SMS-এর PDU পাওয়া যায়নি");
            return;
        }
        StringBuilder text = new StringBuilder();
        String origin = "";
        long receivedAtMs = 0L;
        for (SmsMessage m : messages) {
            if (m == null) continue;
            if (origin.isEmpty() && m.getOriginatingAddress() != null) origin = m.getOriginatingAddress();
            receivedAtMs = Math.max(receivedAtMs, m.getTimestampMillis());
            text.append(m.getMessageBody()).append('\n');
        }
        queuePaymentSms(context, origin, text.toString().trim(),
            receivedAtMs > 0L ? receivedAtMs : System.currentTimeMillis());
    }

    // Scan previously received inbox messages for up to 30 days. This covers payments that
    // arrived before the customer opened the Mini App and created a request.
    public static void scanRecentInbox(Context context) {
        SharedPreferences prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE);
        if (!prefs.getBoolean("listener_enabled", false) || TokenVault.get(context) == null ||
            context.checkSelfPermission(android.Manifest.permission.READ_SMS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return;
        android.database.Cursor cursor = null;
        try {
            // On launch and while active, rescan the last 30 days of inbox SMS.
            // This re-sends previously queued events so the server can correct their
            // original receive timestamps; provider transaction IDs remain idempotent.
            int appVersion = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionCode;
            SharedPreferences queuePrefs = context.getSharedPreferences("sms_queue", Context.MODE_PRIVATE);
            long lastRescanAt = queuePrefs.getLong("inbox_rescan_at", 0L);
            // Re-scan after the user returns to the SMS app, so an old Inbox
            // payment can be reconciled with a newly-created Mini App request.
            if (queuePrefs.getInt("inbox_rescan_version", 0) != appVersion ||
                System.currentTimeMillis() - lastRescanAt > 2L * 60L * 1000L) {
                queuePrefs.edit().remove("seen")
                    .putInt("inbox_rescan_version", appVersion)
                    .putLong("inbox_rescan_at", System.currentTimeMillis()).apply();
            }
            long since = System.currentTimeMillis() - 30L * 24L * 60L * 60L * 1000L;
            cursor = context.getContentResolver().query(
                android.provider.Telephony.Sms.Inbox.CONTENT_URI,
                new String[]{android.provider.Telephony.Sms.ADDRESS, android.provider.Telephony.Sms.BODY, android.provider.Telephony.Sms.DATE},
                android.provider.Telephony.Sms.DATE + ">=?",
                new String[]{String.valueOf(since)},
                android.provider.Telephony.Sms.DATE + " DESC LIMIT 2000"
            );
            if (cursor == null) return;
            int addressCol = cursor.getColumnIndex(android.provider.Telephony.Sms.ADDRESS);
            int bodyCol = cursor.getColumnIndex(android.provider.Telephony.Sms.BODY);
            int dateCol = cursor.getColumnIndex(android.provider.Telephony.Sms.DATE);
            while (cursor.moveToNext()) {
                String address = addressCol >= 0 ? cursor.getString(addressCol) : "";
                String body = bodyCol >= 0 ? cursor.getString(bodyCol) : "";
                long receivedAtMs = dateCol >= 0 ? cursor.getLong(dateCol) : System.currentTimeMillis();
                if (body != null && !body.trim().isEmpty()) queuePaymentSms(context, address, body, receivedAtMs);
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not scan recent SMS inbox", e);
            SmsQueue.recordIgnored(context, "পুরোনো SMS scan করা যায়নি: " + e.getClass().getSimpleName());
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    private static void queuePaymentSms(Context context, String origin, String raw, long receivedAtMs) {
        SharedPreferences p = context.getSharedPreferences("settings", Context.MODE_PRIVATE);
        if (!p.getBoolean("listener_enabled", false)) { SmsQueue.recordIgnored(context, "Listener বন্ধ"); return; }
        if (TokenVault.get(context) == null) { SmsQueue.recordIgnored(context, "ফোন Pair করা নেই"); return; }
        if (raw == null || raw.trim().isEmpty()) return;
        String source = (origin + " " + raw).toLowerCase(Locale.ROOT);
        String provider = source.contains("nagad") ? "Nagad" : (source.contains("bkash") ? "bKash" :
            (isNagadTemplate(raw) ? "Nagad" : (isBkashTemplate(raw) ? "bKash" : "")));
        if (!isRelevant(raw)) return;
        if (provider.isEmpty()) return;
        String trx = transactionId(raw);
        if (trx.isEmpty()) return;
        if (!SmsQueue.recordQueued(context, provider, raw, trx)) return;
        Data data = new Data.Builder().putString("provider", provider)
            .putString("raw_message", raw).putString("transaction_id", trx)
            .putLong("received_at_ms", receivedAtMs).build();
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED).build();
        OneTimeWorkRequest work = new OneTimeWorkRequest.Builder(SmsForwardWorker.class)
            .setInputData(data).setConstraints(constraints)
            .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(
            "mfs-sms-serial-queue", ExistingWorkPolicy.APPEND_OR_REPLACE, work);
    }

    private static boolean isNagadTemplate(String raw) {
        String x = raw == null ? "" : raw.toLowerCase(Locale.ROOT);
        return (x.contains("money received") || x.contains("cash in received")) &&
            x.contains("amount") && (x.contains("sender") || x.contains("uddokta")) && (x.contains("txnid") || x.contains("txn id") || x.contains("trx id") || x.contains("transaction id"));
    }

    private static boolean isBkashTemplate(String raw) {
        String x = raw == null ? "" : raw.toLowerCase(Locale.ROOT);
        return x.contains("you have received") && x.contains("tk") &&
            x.contains(" from ") && (x.contains("trxid") || x.contains("trx id") || x.contains("txn id") || x.contains("transaction id"));
    }

    private static String transactionId(String raw) {
        java.util.regex.Matcher m = java.util.regex.Pattern
            .compile("(?i)(?:Trx\\s*ID|Txn\\s*ID|Transaction\\s*ID)\\s*[:：#=\\-]?\\s*([A-Z0-9][A-Z0-9_-]{3,39})")
            .matcher(raw == null ? "" : raw);
        return m.find() ? m.group(1).toUpperCase(Locale.ROOT) : "";
    }

    private static boolean isRelevant(String value) {
        String x = value.toLowerCase(Locale.ROOT);
        if (x.contains("mobile recharge request received") || x.contains("recharge request")) return false;
        return x.contains("you have received") || x.contains("money received") || x.contains("cash in received");
    }
}
