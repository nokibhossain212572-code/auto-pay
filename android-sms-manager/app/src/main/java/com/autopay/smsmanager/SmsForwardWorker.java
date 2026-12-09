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
        if (provider == null || raw == null || trx == null) return Result.failure();
        try {
            JSONObject body = new JSONObject().put("provider", provider).put("raw_message", raw);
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
            if (message.contains("HTTP_408") || message.contains("HTTP_425") ||
                message.contains("HTTP_429") || message.contains("HTTP_500") ||
                message.contains("HTTP_502") || message.contains("HTTP_503") ||
                message.contains("HTTP_504") || message.contains("timed out") ||
                message.contains("Unable to resolve host") || message.contains("Network is unreachable")) {
                return Result.retry();
            }
            SmsQueue.recordResult(getApplicationContext(), provider, trx, "FAILED: " + message, false);
            return Result.failure();
        }
    }
}
