package com.autopay.smsmanager;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;

final class SmsQueue {
    private static final String PREFS = "sms_queue";
    private static final long MAX_AGE_MS = 30L * 24L * 60L * 60L * 1000L;
    private static final int MAX_SEEN = 2000;
    private static final int MAX_HISTORY = 50;

    static synchronized int pendingCount(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt("pending_count", 0);
    }

    static synchronized void recordScan(Context c, int scanned, int matched, boolean targeted) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        p.edit().putString("last_scan",
            (targeted ? "Request rescan" : "Inbox scan") + ": " + scanned +
            " SMS checked, " + matched + " matching payment(s) queued")
            .putLong("last_scan_at", System.currentTimeMillis()).apply();
    }

    static synchronized void recordBroadcast(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        p.edit().putInt("broadcast_count", p.getInt("broadcast_count", 0) + 1)
            .putLong("last_broadcast_at", System.currentTimeMillis()).apply();
    }

    static synchronized void recordIgnored(Context c, String reason) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        p.edit().putString("last_ignored", reason).putLong("last_ignored_at", System.currentTimeMillis()).apply();
    }

    static synchronized boolean recordQueued(Context c, String provider, String raw, String trx) {
        return recordQueued(c, provider, raw, trx, false);
    }

    // A new Add Balance request may make an older, previously forwarded Inbox SMS
    // eligible. Force mode deliberately replays that SMS; server TxID idempotency
    // remains the final protection against duplicate wallet credits.
    static synchronized boolean recordQueued(Context c, String provider, String raw, String trx, boolean force) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray seen;
        try { seen = new JSONArray(p.getString("seen", "[]")); } catch (Exception e) { seen = new JSONArray(); }
        String key = provider.toLowerCase(java.util.Locale.ROOT) + ":" + trx.toUpperCase(java.util.Locale.ROOT);
        long now = System.currentTimeMillis();
        JSONArray next = new JSONArray();
        for (int i = 0; i < seen.length(); i++) {
            JSONObject item = seen.optJSONObject(i);
            if (item == null || now - item.optLong("at") > MAX_AGE_MS) continue;
            if (key.equals(item.optString("key"))) {
                if (!force) return false;
                next.put(item);
                continue;
            }
            next.put(item);
        }
        JSONObject marker = new JSONObject();
        try { marker.put("key", key); marker.put("at", now); next.put(marker); } catch (Exception ignored) {}
        JSONArray bounded = new JSONArray();
        int start = Math.max(0, next.length() - MAX_SEEN);
        for (int i = start; i < next.length(); i++) bounded.put(next.opt(i));

        JSONObject sms = details(provider, raw, trx, now, "QUEUED — server verification pending");
        JSONArray history = readHistory(p);
        try { history.put(0, sms); } catch (Exception ignored) { history.put(sms); }
        JSONArray kept = new JSONArray();
        for (int i = 0; i < Math.min(history.length(), MAX_HISTORY); i++) kept.put(history.opt(i));
        int pending = p.getInt("pending_count", 0) + 1;
        p.edit().putString("seen", bounded.toString()).putString("history", kept.toString())
            .putInt("pending_count", pending)
            .putString("last_received", summary(sms))
            .apply();
        return true;
    }

    static synchronized void recordStatus(Context c, String provider, String trx, String status) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray history = readHistory(p);
        for (int i = 0; i < history.length(); i++) {
            JSONObject item = history.optJSONObject(i);
            if (item != null && provider.equalsIgnoreCase(item.optString("provider")) && trx.equalsIgnoreCase(item.optString("transaction_id"))) {
                try { item.put("status", status); item.put("updated_at", System.currentTimeMillis()); } catch (Exception ignored) {}
                break;
            }
        }
        p.edit().putString("history", history.toString())
            .putString("last_result", provider + " " + trx + ": " + status).apply();
    }

    static synchronized void recordResult(Context c, String provider, String trx, String status, boolean accepted) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int pending = Math.max(0, p.getInt("pending_count", 0) - 1);
        JSONArray history = readHistory(p);
        for (int i = 0; i < history.length(); i++) {
            JSONObject item = history.optJSONObject(i);
            if (item != null && provider.equalsIgnoreCase(item.optString("provider")) && trx.equalsIgnoreCase(item.optString("transaction_id"))) {
                try { item.put("status", status); item.put("updated_at", System.currentTimeMillis()); } catch (Exception ignored) {}
                break;
            }
        }
        SharedPreferences.Editor edit = p.edit().putInt("pending_count", pending)
            .putString("history", history.toString())
            .putString("last_result", provider + " " + trx + ": " + status);
        if (!accepted) {
            try {
                JSONArray old = new JSONArray(p.getString("seen", "[]"));
                JSONArray next = new JSONArray();
                String key = provider.toLowerCase(java.util.Locale.ROOT) + ":" + trx.toUpperCase(java.util.Locale.ROOT);
                for (int i = 0; i < old.length(); i++) {
                    JSONObject item = old.optJSONObject(i);
                    if (item != null && !key.equals(item.optString("key"))) next.put(item);
                }
                edit.putString("seen", next.toString());
            } catch (Exception ignored) {}
        }
        edit.apply();
    }

    private static JSONObject details(String provider, String raw, String trx, long at, String status) {
        JSONObject o = new JSONObject();
        try {
            java.util.regex.Matcher amount = java.util.regex.Pattern.compile("(?i)(?:received\\s+Tk|Amount\\s*:\\s*Tk)\\s*([\\d,]+(?:\\.\\d{1,2})?)").matcher(raw);
            java.util.regex.Matcher payer = java.util.regex.Pattern.compile("(?i)(?:from|sender)\\s*:?\\s*(01[3-9]\\d{8})").matcher(raw);
            o.put("provider", provider);
            o.put("transaction_id", trx);
            o.put("amount", amount.find() ? amount.group(1).replace(",", "") : "পাওয়া যায়নি");
            o.put("sender", payer.find() ? payer.group(1) : "পাওয়া যায়নি");
            o.put("received_at", at);
            o.put("status", status);
        } catch (Exception ignored) {}
        return o;
    }

    private static JSONArray readHistory(SharedPreferences p) {
        try { return new JSONArray(p.getString("history", "[]")); } catch (Exception e) { return new JSONArray(); }
    }

    private static String summary(JSONObject o) {
        return o.optString("provider") + " | Tk " + o.optString("amount") + " | "
            + o.optString("sender") + " | TrxID " + o.optString("transaction_id");
    }

    static synchronized String historyText(Context c) {
        JSONArray a = readHistory(c.getSharedPreferences(PREFS, Context.MODE_PRIVATE));
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < a.length(); i++) {
            JSONObject o = a.optJSONObject(i);
            if (o == null) continue;
            out.append(o.optString("provider")).append(" | Tk ").append(o.optString("amount"))
                .append(" | ").append(o.optString("sender")).append("\nTrxID: ")
                .append(o.optString("transaction_id")).append(" | ").append(o.optString("status")).append("\n\n");
        }
        return out.length() == 0 ? "এখনো কোনো নতুন SMS আসেনি" : out.toString();
    }

    static synchronized void migrateLegacyQueue(Context c) {
        if (TokenVault.get(c) == null) return;
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray legacy;
        try { legacy = new JSONArray(p.getString("items", "[]")); } catch (Exception e) { return; }
        if (legacy.length() == 0) return;
        for (int i = 0; i < legacy.length(); i++) {
            JSONObject item = legacy.optJSONObject(i);
            if (item == null) continue;
            String provider = item.optString("provider", "");
            String raw = item.optString("raw_message", "");
            String trx = transactionId(raw);
            if (!("bKash".equals(provider) || "Nagad".equals(provider)) || trx.isEmpty()) continue;
            if (!recordQueued(c, provider, raw, trx)) continue;
            androidx.work.Data data = new androidx.work.Data.Builder()
                .putString("provider", provider).putString("raw_message", raw)
                .putString("transaction_id", trx).build();
            androidx.work.Constraints constraints = new androidx.work.Constraints.Builder()
                .setRequiredNetworkType(androidx.work.NetworkType.CONNECTED).build();
            androidx.work.OneTimeWorkRequest work = new androidx.work.OneTimeWorkRequest.Builder(SmsForwardWorker.class)
                .setInputData(data).setConstraints(constraints)
                .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 15, java.util.concurrent.TimeUnit.SECONDS)
                .build();
            androidx.work.WorkManager.getInstance(c).enqueueUniqueWork(
                "mfs-sms-" + provider.toLowerCase(java.util.Locale.ROOT) + "-" + trx,
                androidx.work.ExistingWorkPolicy.KEEP, work);
        }
        p.edit().remove("items").apply();
    }

    private static String transactionId(String raw) {
        java.util.regex.Matcher m = java.util.regex.Pattern
            .compile("(?i)(?:TrxID|TxnID|Transaction\\s*ID)\\s*[: ]\\s*([A-Z0-9_-]{4,40})")
            .matcher(raw == null ? "" : raw);
        return m.find() ? m.group(1).toUpperCase(java.util.Locale.ROOT) : "";
    }

    static String diagnostic(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return "Android SMS broadcast: " + p.getInt("broadcast_count", 0)
            + "\n" + p.getString("last_received", "এখনো কোনো পেমেন্ট SMS শনাক্ত হয়নি")
            + "\nশেষে বাদ পড়ার কারণ: " + p.getString("last_ignored", "কোনোটি নেই")
            + "\n" + p.getString("last_result", "এখনো কোনো SMS সার্ভারে পাঠানো হয়নি")
            + "\nPending delivery jobs: " + p.getInt("pending_count", 0);
    }
}
