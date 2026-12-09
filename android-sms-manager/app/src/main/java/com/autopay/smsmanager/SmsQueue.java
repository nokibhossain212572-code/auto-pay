package com.autopay.smsmanager;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;

final class SmsQueue {
    private static final String PREFS = "sms_queue";
    private static final int MAX_QUEUE = 30;
    private static final long MAX_AGE_MS = 24L * 60L * 60L * 1000L;

    static synchronized void enqueue(Context c, String provider, String raw) throws Exception {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray old = new JSONArray(p.getString("items", "[]"));
        String trx = transactionId(raw);
        JSONArray bounded = new JSONArray();
        // Do not enqueue the same transaction repeatedly if Android redelivers an SMS.
        for (int i = 0; i < old.length(); i++) {
            JSONObject existing = old.optJSONObject(i);
            if (existing == null) continue;
            if (System.currentTimeMillis() - existing.optLong("queued_at") > MAX_AGE_MS) continue;
            if (!trx.isEmpty() && trx.equalsIgnoreCase(transactionId(existing.optString("raw_message")))) continue;
            bounded.put(existing);
        }
        JSONObject item = new JSONObject();
        item.put("provider", provider);
        item.put("raw_message", raw);
        item.put("queued_at", System.currentTimeMillis());
        bounded.put(item);
        JSONArray limited = new JSONArray();
        int start = Math.max(0, bounded.length() - MAX_QUEUE);
        for (int i = start; i < bounded.length(); i++) limited.put(bounded.getJSONObject(i));
        p.edit().putString("items", limited.toString())
            .putString("last_received", provider + " SMS received; sending newest transaction first")
            .apply();
    }

    private static String transactionId(String raw) {
        java.util.regex.Matcher m = java.util.regex.Pattern
            .compile("(?i)(?:TrxID|TxnID|Transaction\\s*ID)\\s*[: ]\\s*([A-Z0-9_-]{4,40})")
            .matcher(raw == null ? "" : raw);
        return m.find() ? m.group(1).toUpperCase(java.util.Locale.ROOT) : "";
    }

    static synchronized void flush(Context c) throws Exception {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray items = new JSONArray(p.getString("items", "[]"));
        JSONArray remaining = new JSONArray();
        String last = p.getString("last_result", "");
        // Newest SMS goes first, so a stale/offline queue cannot hold up the latest payment.
        for (int i = items.length() - 1; i >= 0; i--) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            if (System.currentTimeMillis() - item.optLong("queued_at") > MAX_AGE_MS) {
                last = "Old queued SMS expired locally; it was not resent";
                continue;
            }
            try {
                JSONObject response = ApiClient.post(c, "/api/sms-bridge/verify", item, true);
                String status = response.optString("status", "RECEIVED");
                boolean credited = response.optBoolean("credited", false);
                last = "Server received " + item.optString("provider") + " SMS: " + status
                    + (credited ? " (wallet credited)" : " (not credited)");
            } catch (Exception e) {
                String message = e.getMessage() == null ? "Unknown error" : e.getMessage();
                if (message.startsWith("HTTP_422")) {
                    last = "SERVER REJECTED SMS (422): " + message;
                } else {
                    remaining.put(item);
                    last = "SEND FAILED; " + remaining.length() + " SMS waiting: " + message;
                }
            }
        }
        p.edit().putString("items", remaining.toString()).putString("last_result", last)
            .putLong("last_flush_at", System.currentTimeMillis()).apply();
    }

    static String diagnostic(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int pending = 0;
        try { pending = new JSONArray(p.getString("items", "[]")).length(); } catch (Exception ignored) {}
        String received = p.getString("last_received", "এই অ্যাপ এখনো কোনো SMS পায়নি");
        String result = p.getString("last_result", "এখনো কোনো SMS সার্ভারে পাঠানো হয়নি");
        return received + "\\n" + result + "\\nPending queue: " + pending;
    }
}
