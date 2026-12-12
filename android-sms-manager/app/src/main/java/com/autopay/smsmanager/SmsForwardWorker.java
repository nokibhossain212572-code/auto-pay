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
            boolean credited = response.optBoolean("credited", false);
            String rawStatus = response.optString("status", credited ? "SUCCESSFUL" : "RECEIVED");
            boolean awaitingMatch = !credited &&
                ("UNMATCHED".equalsIgnoreCase(rawStatus) || "RECEIVED".equalsIgnoreCase(rawStatus));
            if (awaitingMatch && getRunAttemptCount() < 3) {
                // The server has stored the TxID safely. Retry a few times so a
                // just-created Add Balance request can be matched without the
                // user opening SMS Manager. Repeated verification is idempotent.
                SmsQueue.recordStatus(getApplicationContext(), provider, trx,
                    "SMS server-এ সংরক্ষিত — automatic match retry " + (getRunAttemptCount() + 1) + "/3");
                return Result.retry();
            }
            String status;
            if (credited) status = rawStatus + " — Wallet credited";
            else if ("PENDING_ADMIN_REVIEW".equalsIgnoreCase(rawStatus) ||
                     "MATCHED_PENDING_REVIEW".equalsIgnoreCase(rawStatus))
                status = rawStatus + " — Admin review required";
            else if (awaitingMatch)
                status = "SMS server-এ সংরক্ষিত — নতুন matching Add Balance request এলে reconcile হবে";
            else status = rawStatus + " — Automatic credit not confirmed";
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
