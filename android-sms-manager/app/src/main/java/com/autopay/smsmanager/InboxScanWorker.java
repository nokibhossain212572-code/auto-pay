package com.autopay.smsmanager;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Reconciles server-side Add Balance requests against the device Inbox while
 * the UI is closed. A request is marked reconciled only after a matching SMS
 * was actually queued; otherwise later runs retry the scan.
 */
public class InboxScanWorker extends Worker {
    public InboxScanWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        try {
            // Forward any new, unseen incoming payment SMS first.
            SmsReceiver.scanRecentInbox(context);

            if (!context.getSharedPreferences("settings", Context.MODE_PRIVATE)
                    .getBoolean("listener_enabled", false) || TokenVault.get(context) == null) {
                return Result.success();
            }

            JSONObject response = ApiClient.get(context, "/api/sms-bridge/requests/list");
            JSONArray requests = response.optJSONArray("requests");
            if (requests == null) return Result.success();

            SharedPreferences queue = context.getSharedPreferences("sms_queue", Context.MODE_PRIVATE);
            String previousId = queue.getString("last_reconcile_success_request_id", "");
            for (int i = 0; i < requests.length(); i++) {
                JSONObject request = requests.optJSONObject(i);
                if (request == null) continue;
                String status = request.optString("status", "").toLowerCase(java.util.Locale.ROOT);
                if (!"pending".equals(status) && !"expired".equals(status)) continue;
                String id = request.optString("id", "");
                if (id.isEmpty() || id.equals(previousId)) continue;

                int matched = SmsReceiver.scanRecentInboxForRequest(
                    context,
                    request.optString("payment_method", ""),
                    request.optString("sender_number", ""),
                    request.optString("requested_amount", "")
                );
                if (matched > 0) {
                    queue.edit().putString("last_reconcile_success_request_id", id).apply();
                    break;
                }
                // No matching Inbox SMS yet: leave the request eligible for the
                // next periodic run instead of permanently skipping it.
            }
            return Result.success();
        } catch (Exception e) {
            return Result.retry();
        }
    }
}