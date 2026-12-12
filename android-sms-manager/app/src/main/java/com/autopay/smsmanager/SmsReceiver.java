package com.autopay.smsmanager;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

public class SmsReceiver extends BroadcastReceiver {
    private static final String TAG = "AutoPaySms";

    @Override public void onReceive(Context context, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
        processIncoming(context, Telephony.Sms.Intents.getMessagesFromIntent(intent), goAsync());
    }

    public static void processIncoming(Context context, SmsMessage[] messages, BroadcastReceiver.PendingResult pending) {
        Context app = context.getApplicationContext();
        new Thread(() -> {
            try { processIncomingInternal(app, messages); }
            finally { pending.finish(); }
        }, "autopay-sms-broadcast").start();
    }

    private static void processIncomingInternal(Context context, SmsMessage[] messages) {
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
            receivedAtMs > 0L ? receivedAtMs : System.currentTimeMillis(), false, true);
    }

    // Scan previously received inbox messages for up to 30 days. This covers payments that
    // arrived before the customer opened the Mini App and created a request.
    public static int scanRecentInbox(Context context) {
        return scanInbox(context, null, null, null, false, false);
    }

    // Fast path for the foreground monitor / SMS Inbox ContentObserver.
    // It checks only recent messages and sends unseen payment SMS directly.
    public static int scanRecentInboxFast(Context context) {
        return scanInbox(context, null, null, null, false, true);
    }

    // Called when the SMS device sees a newly submitted Add Balance request.
    // Replays only old Inbox payments with the exact method + sender + amount.
    public static int scanRecentInboxForRequest(Context context, String method, String sender, String amount) {
        return scanInbox(context, method, sender, amount, true, false);
    }

    private static int scanInbox(Context context, String targetMethod, String targetSender,
                                  String targetAmount, boolean forceReplay, boolean directDelivery) {
        SharedPreferences prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE);
        if (!prefs.getBoolean("listener_enabled", false) || TokenVault.get(context) == null ||
            context.checkSelfPermission(android.Manifest.permission.READ_SMS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return 0;
        android.database.Cursor cursor = null;
        int scanned = 0;
        int matched = 0;
        try {
            long since = System.currentTimeMillis() - (directDelivery
                ? 24L * 60L * 60L * 1000L
                : 30L * 24L * 60L * 60L * 1000L);
            cursor = context.getContentResolver().query(
                android.provider.Telephony.Sms.Inbox.CONTENT_URI,
                new String[]{android.provider.Telephony.Sms.ADDRESS, android.provider.Telephony.Sms.BODY, android.provider.Telephony.Sms.DATE},
                android.provider.Telephony.Sms.DATE + ">=?",
                new String[]{String.valueOf(since)},
                android.provider.Telephony.Sms.DATE + (directDelivery ? " DESC LIMIT 100" : " DESC LIMIT 5000")
            );
            if (cursor == null) {
                SmsQueue.recordIgnored(context, "SMS Inbox query পাওয়া যায়নি");
                return 0;
            }
            int addressCol = cursor.getColumnIndex(android.provider.Telephony.Sms.ADDRESS);
            int bodyCol = cursor.getColumnIndex(android.provider.Telephony.Sms.BODY);
            int dateCol = cursor.getColumnIndex(android.provider.Telephony.Sms.DATE);
            while (cursor.moveToNext()) {
                scanned++;
                String address = addressCol >= 0 ? cursor.getString(addressCol) : "";
                String body = bodyCol >= 0 ? cursor.getString(bodyCol) : "";
                long receivedAtMs = dateCol >= 0 ? cursor.getLong(dateCol) : System.currentTimeMillis();
                if (body == null || body.trim().isEmpty()) continue;
                if (forceReplay && !matchesRequest(address, body, targetMethod, targetSender, targetAmount)) continue;
                int before = SmsQueue.pendingCount(context);
                queuePaymentSms(context, address, body, receivedAtMs, forceReplay, directDelivery);
                if (SmsQueue.pendingCount(context) > before) matched++;
            }
            SmsQueue.recordScan(context, scanned, matched, forceReplay);
            return matched;
        } catch (Exception e) {
            Log.w(TAG, "Could not scan recent SMS inbox", e);
            SmsQueue.recordIgnored(context, "পুরোনো SMS scan করা যায়নি: " + e.getClass().getSimpleName());
            return 0;
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    private static boolean matchesRequest(String origin, String raw, String method, String sender, String amount) {
        String source = (String.valueOf(origin) + " " + raw).toLowerCase(Locale.ROOT);
        String provider = source.contains("nagad") ? "Nagad" : (source.contains("bkash") ? "bKash" :
            (isNagadTemplate(raw) ? "Nagad" : (isBkashTemplate(raw) ? "bKash" : "")));
        if (provider.isEmpty() || method == null || !provider.equalsIgnoreCase(method) || !isRelevant(raw)) return false;
        String trx = transactionId(raw);
        if (trx.isEmpty()) return false;
        java.util.regex.Matcher payer = java.util.regex.Pattern
            .compile("(?i)(?:from|sender|uddokta)\\s*:?\\s*(01[3-9]\\d{8})").matcher(raw);
        java.util.regex.Matcher value = java.util.regex.Pattern
            .compile("(?i)(?:received\\s+Tk|Amount\\s*:\\s*Tk)\\s*([\\d,]+(?:\\.\\d{1,2})?)").matcher(raw);
        if (!payer.find() || !value.find()) return false;
        String normalizedSender = payer.group(1).replaceAll("\\D", "");
        String normalizedAmount;
        try { normalizedAmount = new java.math.BigDecimal(value.group(1).replace(",", "")).setScale(2, java.math.RoundingMode.HALF_UP).toPlainString(); }
        catch (Exception e) { return false; }
        String wantedSender = String.valueOf(sender == null ? "" : sender).replaceAll("\\D", "");
        try {
            String wantedAmount = new java.math.BigDecimal(String.valueOf(amount)).setScale(2, java.math.RoundingMode.HALF_UP).toPlainString();
            return normalizedSender.equals(wantedSender) && normalizedAmount.equals(wantedAmount);
        } catch (Exception e) { return false; }
    }

    private static void queuePaymentSms(Context context, String origin, String raw, long receivedAtMs) {
        queuePaymentSms(context, origin, raw, receivedAtMs, false, false);
    }

    private static void queuePaymentSms(Context context, String origin, String raw, long receivedAtMs, boolean forceReplay) {
        queuePaymentSms(context, origin, raw, receivedAtMs, forceReplay, false);
    }

    private static void queuePaymentSms(Context context, String origin, String raw, long receivedAtMs, boolean forceReplay, boolean directDelivery) {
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
        if (!SmsQueue.recordQueued(context, provider, raw, trx, forceReplay)) return;
        Data data = new Data.Builder().putString("provider", provider)
            .putString("raw_message", raw).putString("transaction_id", trx)
            .putLong("received_at_ms", receivedAtMs).build();
        String workName = "mfs-sms-" + provider.toLowerCase(Locale.ROOT) + "-" + trx.toUpperCase(Locale.ROOT);
        if (directDelivery) {
            // Persist a delayed WorkManager safety-net BEFORE attempting the fast
            // HTTP path. If Android kills this process after the broadcast is
            // received (for example, the user swipes the app away), the SMS is
            // still delivered later. The server's TxID idempotency prevents a
            // second wallet credit if the fast request already committed.
            OneTimeWorkRequest fallback = new OneTimeWorkRequest.Builder(SmsForwardWorker.class)
                .setInputData(data)
                .setConstraints(new androidx.work.Constraints.Builder()
                    .setRequiredNetworkType(androidx.work.NetworkType.CONNECTED).build())
                .setInitialDelay(8, TimeUnit.SECONDS)
                .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 5, TimeUnit.SECONDS)
                .build();
            WorkManager workManager = WorkManager.getInstance(context);
            workManager.enqueueUniqueWork(workName, ExistingWorkPolicy.KEEP, fallback);
            try {
                org.json.JSONObject body = new org.json.JSONObject()
                    .put("provider", provider).put("raw_message", raw)
                    .put("received_at_ms", receivedAtMs);
                org.json.JSONObject response = ApiClient.postFast(context, "/api/sms-bridge/verify", body, true);
                boolean ok = response.optBoolean("ok", false);
                if (!ok) {
                    SmsQueue.recordResult(context, provider, trx, "Server returned no confirmation; retry queued", false);
                    return;
                }
                boolean credited = response.optBoolean("credited", false);
                String rawStatus = response.optString("status", credited ? "SUCCESSFUL" : "RECEIVED");
                boolean awaitingMatch = !credited &&
                    ("UNMATCHED".equalsIgnoreCase(rawStatus) || "RECEIVED".equalsIgnoreCase(rawStatus));
                if (credited) {
                    String status = rawStatus + " — Wallet credited";
                    SmsQueue.recordResult(context, provider, trx, status, true);
                    workManager.cancelUniqueWork(workName);
                } else if (awaitingMatch) {
                    // Do NOT cancel the durable retry merely because the server
                    // stored the SMS. A request may have been created moments
                    // later or the first DB lookup may have raced the request.
                    // Re-verification is idempotent and can match this same TxID.
                    SmsQueue.recordStatus(context, provider, trx,
                        "SMS server-এ সংরক্ষিত — Add Balance match retry চলছে");
                } else {
                    String status = "PENDING_ADMIN_REVIEW".equalsIgnoreCase(rawStatus) ||
                        "MATCHED_PENDING_REVIEW".equalsIgnoreCase(rawStatus)
                        ? rawStatus + " — Admin review required"
                        : rawStatus + " — Automatic credit not confirmed";
                    SmsQueue.recordResult(context, provider, trx, status, true);
                    workManager.cancelUniqueWork(workName);
                }
            } catch (Exception e) {
                // Leave the already-persisted safety-net in place. It will retry
                // when the network is available, even if this process disappears.
                Log.w(TAG, "Fast SMS verification failed; durable retry remains queued", e);
            }
        } else {
            OneTimeWorkRequest work = new OneTimeWorkRequest.Builder(SmsForwardWorker.class)
                .setInputData(data)
                .setExpedited(androidx.work.OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 5, TimeUnit.SECONDS)
                .build();
            WorkManager.getInstance(context).enqueueUniqueWork(workName, ExistingWorkPolicy.KEEP, work);
        }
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
