package com.autopay.smsmanager;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;

final class SmsQueue {
    private static final String PREFS = "sms_queue";

    static synchronized void enqueue(Context c, String provider, String raw) throws Exception {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray old = new JSONArray(p.getString("items", "[]"));
        JSONObject item = new JSONObject();
        item.put("provider", provider);
        item.put("raw_message", raw);
        item.put("queued_at", System.currentTimeMillis());
        old.put(item);
        JSONArray bounded = new JSONArray();
        int start = Math.max(0, old.length() - 100);
        for (int i = start; i < old.length(); i++) bounded.put(old.getJSONObject(i));
        p.edit().putString("items", bounded.toString())
            .putString("last_received", provider + " SMS received; waiting to send")
            .apply();
    }

    static synchronized void flush(Context c) throws Exception {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray items = new JSONArray(p.getString("items", "[]"));
        JSONArray remaining = new JSONArray();
        String last = p.getString("last_result", "");
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            try {
                JSONObject response = ApiClient.post(c, "/api/sms-bridge/verify", item, true);
                String status = response.optString("status", "RECEIVED");
                boolean credited = response.optBoolean("credited", false);
                last = "Server received " + item.optString("provider") + " SMS: " + status
                    + (credited ? " (wallet credited)" : " (not credited)");
            } catch (Exception e) {
                String message = e.getMessage() == null ? "Unknown error" : e.getMessage();
                if (message.startsWith("HTTP_422")) {
                    // Permanent parser rejection: surface the reason instead of silently discarding it.
                    last = "SERVER REJECTED SMS (422): " + message;
                    continue;
                }
                remaining.put(item);
                for (int j = i + 1; j < items.length(); j++) remaining.put(items.getJSONObject(j));
                last = "SEND FAILED; " + remaining.length() + " SMS waiting: " + message;
                break;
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
