package com.autopay.smsmanager;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.Context;
import android.database.ContentObserver;
import android.provider.Telephony;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;

/**
 * Keeps the paired payment listener active while the Mini App is used and
 * the SMS Manager UI is in the background. It asks the worker to reconcile
 * pending deposit requests every 30 seconds.
 */
public class RequestMonitorService extends Service {
    private static final String CHANNEL = "autopay_request_monitor";
    private static final int NOTIFICATION_ID = 721;
    private static final long INTERVAL_MS = 30_000L;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private ContentObserver inboxObserver;

    private final Runnable fastInboxScan = () -> {
        boolean enabled = getSharedPreferences("settings", Context.MODE_PRIVATE)
            .getBoolean("listener_enabled", false);
        if (!enabled || TokenVault.get(RequestMonitorService.this) == null) return;
        new Thread(() -> SmsReceiver.scanRecentInboxFast(getApplicationContext()),
            "autopay-inbox-fast-scan").start();
    };

    private final Runnable monitor = new Runnable() {
        @Override public void run() {
            boolean enabled = getSharedPreferences("settings", Context.MODE_PRIVATE)
                .getBoolean("listener_enabled", false);
            if (!enabled || TokenVault.get(RequestMonitorService.this) == null) {
                stopSelf();
                return;
            }
            // Do not wait for WorkManager to schedule the new-SMS path. The
            // foreground service scans the newest Inbox messages directly;
            // WorkManager remains the durable reconciliation fallback.
            handler.post(fastInboxScan);
            OneTimeWorkRequest scan = new OneTimeWorkRequest.Builder(InboxScanWorker.class).build();
            WorkManager.getInstance(getApplicationContext()).enqueueUniqueWork(
                "autopay-request-monitor-scan", ExistingWorkPolicy.KEEP, scan);
            handler.postDelayed(this, INTERVAL_MS);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        createChannel();
        // SMS_RECEIVED is the primary path. The Inbox observer is a second
        // immediate path for devices/OEMs that delay or suppress that broadcast.
        inboxObserver = new ContentObserver(handler) {
            @Override public void onChange(boolean selfChange, android.net.Uri uri) {
                handler.removeCallbacks(fastInboxScan);
                handler.postDelayed(fastInboxScan, 300L);
            }
        };
        try {
            getContentResolver().registerContentObserver(
                Telephony.Sms.Inbox.CONTENT_URI, true, inboxObserver);
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        boolean enabled = getSharedPreferences("settings", Context.MODE_PRIVATE)
            .getBoolean("listener_enabled", false);
        if (!enabled || TokenVault.get(this) == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        Notification notification = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("Auto Pay SMS Listener চালু")
            .setContentText("Pending deposit প্রতি ৩০ সেকেন্ডে যাচাই হচ্ছে")
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
        startForeground(NOTIFICATION_ID, notification);
        handler.removeCallbacks(fastInboxScan);
        handler.post(fastInboxScan);
        handler.removeCallbacks(monitor);
        handler.post(monitor);
        return START_STICKY;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL, "Auto Pay Request Monitor", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Background matching of submitted Add Balance requests");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.createNotificationChannel(channel);
        }
    }

    @Override public void onDestroy() {
        handler.removeCallbacks(monitor);
        handler.removeCallbacks(fastInboxScan);
        if (inboxObserver != null) {
            try { getContentResolver().unregisterContentObserver(inboxObserver); }
            catch (Exception ignored) {}
            inboxObserver = null;
        }
        super.onDestroy();
    }

    @Nullable @Override public IBinder onBind(Intent intent) { return null; }
}
