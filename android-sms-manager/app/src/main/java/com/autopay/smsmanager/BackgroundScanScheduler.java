package com.autopay.smsmanager;

import android.content.Context;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import java.util.concurrent.TimeUnit;

/** Keeps old Inbox payments reconcilable without requiring the app UI to be opened. */
final class BackgroundScanScheduler {
    private BackgroundScanScheduler() {}

    static void ensureScheduled(Context context) {
        Context app = context.getApplicationContext();
        WorkManager wm = WorkManager.getInstance(app);
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.NOT_REQUIRED)
            .build();

        PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(
            InboxScanWorker.class, 15, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build();
        wm.enqueueUniquePeriodicWork(
            "autopay-background-inbox-scan",
            ExistingPeriodicWorkPolicy.UPDATE,
            periodic
        );

        OneTimeWorkRequest immediate = new OneTimeWorkRequest.Builder(InboxScanWorker.class)
            .setConstraints(constraints)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build();
        wm.enqueueUniqueWork(
            "autopay-background-inbox-scan-now",
            ExistingWorkPolicy.KEEP,
            immediate
        );
    }
}