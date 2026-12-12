package com.autopay.smsmanager;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import org.json.JSONObject;
import java.io.IOException;

public class SmsForwardWorker extends Worker {
    public SmsForwardWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    @NonNull @Override public Result doWork() {
        String provider = getInputData().getString("provider");
        String raw = getInputData().getString("raw_message");
        String trx = getInputData().getString("transaction_id");
        long receivedAtMs = getInputData().getLong("received_at_ms", 0L);
        if (provider == null || raw == null || trx == null) return Result.failure();
        try {
            JSONObject body = new JSONObject().put("provider", provider).put("raw_message", raw);
            if (receivedAtMs > 0L) body.put("received_at_ms", receivedAtMs);
            JSONObject response = ApiClient.post(getApplicationContext(), "/api/sms-bridge/verify", body, true);
            boolean ok = response.optBoolean("ok", false);
            if (!ok) {
                SmsQueue.recordResult(getApplicationContext(), provider, trx, "Server returned no confirmation", false);
                return Result.failure();
            }
            String status = response.optString("status", response.optBoolean("credited", false) ? "SUCCESSFUL" : "RECEIVED");
            if (response.optBoolean("credited", false)) status += " — Wallet credited";
            else if (response.optBoolean("duplicate", false)) status += " — Duplicate ignored";
            else status += " — No automatic credit";
            SmsQueue.recordResult(getApplicationContext(), provider, trx, status, true);
            return Result.success();
        } catch (Exception e) {
            String message = e.getMessage() == null ? "" : e.getMessage();
            String lower = message.toLowerCase(java.util.Locale.ROOT);
            boolean permanentClientError = message.matches("(?s).*HTTP_4(?!08|25|29)\\d\\d.*");
            boolean retryable = !permanentClientError || lower.contains("timeout") ||
                lower.contains("unable to resolve host") || lower.contains("network is unreachable") ||
                lower.contains("connection reset") || lower.contains("connection refused");
            // Keep transient server failures (including HTTP 5xx) in WorkManager
            // until the API recovers. A fixed five-attempt cap discarded valid
            // payment SMS while the backend was temporarily unavailable.
            if (retryable) return Result.retry();
            SmsQueue.recordResult(getApplicationContext(), provider, trx,
                "FAILED after " + (getRunAttemptCount() + 1) + " attempts: " + message, false);
            return Result.failure();
        }
    }
}
