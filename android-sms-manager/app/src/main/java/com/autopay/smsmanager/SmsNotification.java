package com.autopay.smsmanager;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

public final class SmsNotification {
    private static final String CHANNEL_ID = "incoming_sms_messages";
    private static final String GROUP_KEY = "com.autopay.smsmanager.SMS";
    private SmsNotification() {}

    public static void show(Context context, String address, String body, long timestamp) {
        if (address == null || address.trim().isEmpty()) address = "Unknown sender";
        createChannel(context);
        int id = address.hashCode() & 0x7fffffff;
        Intent open = new Intent(context, MainActivity.class);
        open.setAction("com.autopay.smsmanager.OPEN_CONVERSATION");
        open.putExtra("open_sms_address", address);
        open.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(context, id, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String preview = body == null ? "" : body.trim();
        if (preview.length() > 180) preview = preview.substring(0, 177) + "...";
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.sym_action_email)
            .setContentTitle(address)
            .setContentText(preview.isEmpty() ? "নতুন SMS এসেছে" : preview)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body == null ? "" : body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setGroup(GROUP_KEY)
            .setContentIntent(tap)
            .setWhen(timestamp > 0 ? timestamp : System.currentTimeMillis())
            .setShowWhen(true);
        try {
            NotificationManagerCompat.from(context).notify(id, notification.build());
        } catch (SecurityException ignored) {
            // Android 13+ notification permission has not been granted.
        }
    }

    public static void clear(Context context, String address) {
        if (address == null) return;
        NotificationManagerCompat.from(context).cancel(address.hashCode() & 0x7fffffff);
    }

    private static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
            "নতুন SMS", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("নতুন মেসেজের নোটিফিকেশন");
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);
    }
}