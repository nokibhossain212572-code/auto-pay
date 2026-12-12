package com.autopay.smsmanager;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

/**
 * Periodically scans the device Inbox so payments received before an Add Balance
 * request can still be forwarded and reconciled even when the app is not open.
 */
public class InboxScanWorker extends Worker {
    public InboxScanWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull @Override public Result doWork() {
        try {
            SmsReceiver.scanRecentInbox(getApplicationContext());
            return Result.success();
        } catch (Exception e) {
            return Result.retry();
        }
    }
}
