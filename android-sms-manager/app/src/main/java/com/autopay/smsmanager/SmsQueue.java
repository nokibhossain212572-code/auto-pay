package com.autopay.smsmanager;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;

final class SmsQueue {
    private static final String PREFS = "sms_queue";
    private static final long MAX_AGE_MS = 24L * 60L * 60L * 1000L;
    private static final int MAX_SEEN = 2000;

    // WorkManager owns the durable delivery queue. These preferences are only
    // lightweight diagnostics and a duplicate-enqueue guard.
    static synchronized boolean recordQueued(Context c, String provider, String raw, String trx) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONArray seen;
        try { seen = new JSONArray(p.getString("seen", "[]")); } catch (Exception e) { seen = new JSONArray(); }
        String key = provider.toLowerCase(java.util.Locale.ROOT) + ":" + trx.toUpperCase(java.util.Locale.ROOT);
        long now = System.currentTimeMillis();
        JSONArray next = new JSONArray();
        for (int i = 0; i < seen.length(); i++) {
            JSONObject item = seen.optJSONObject(i);
            if (item == null || now - item.optLong("at") > MAX_AGE_MS) continue;
            if (key.equals(item.optString("key"))) return false;
            next.put(item);
        }
        JSONObject marker = new JSONObject();
        try { marker.put("key", key); marker.put("at", now); next.put(marker); } catch (Exception ignored) {}
        JSONArray bounded = new JSONArray();
        int start = Math.max(0, next.length() - MAX_SEEN);
        for (int i = start; i < next.length(); i++) bounded.put(next.opt(i));
        int pending = p.getInt("pending_count", 0) + 1;
        p.edit().putString("seen", bounded.toString()).putInt("pending_count", pending)
            .putString("last_received", provider + " SMS queued for server verification")
            .apply();
        return true;
    }

    static synchronized void recordResult(Context c, String provider, String trx, String status, boolean accepted) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int pending = Math.max(0, p.getInt("pending_count", 0) - 1);
        SharedPreferences.Editor edit = p.edit().putInt("pending_count", pending)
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

    static String diagnostic(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return p.getString("last_received", "এই অ্যাপ এখনো কোনো SMS পায়নি")
            + "\n" + p.getString("last_result", "এখনো কোনো SMS সার্ভারে পাঠানো হয়নি")
            + "\nPending delivery jobs: " + p.getInt("pending_count", 0);
    }
}
