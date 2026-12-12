package com.autopay.smsmanager;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            context.getSharedPreferences("settings", Context.MODE_PRIVATE)
                .edit().putBoolean("boot_seen", true).apply();
            BackgroundScanScheduler.ensureScheduled(context);
        }
    }
}