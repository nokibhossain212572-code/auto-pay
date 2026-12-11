package com.autopay.smsmanager;

import android.app.IntentService;
import android.content.Intent;
import android.net.Uri;
import android.telephony.SmsManager;
import android.text.TextUtils;
import android.util.Log;

public class RespondViaMessageService extends IntentService {
    public RespondViaMessageService() { super("AutoPayRespondViaMessage"); }

    @Override protected void onHandleIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        String address = data == null ? null : data.getSchemeSpecificPart();
        String message = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (TextUtils.isEmpty(address) || TextUtils.isEmpty(message)) return;
        try {
            SmsManager manager = SmsManager.getDefault();
            java.util.ArrayList<String> parts = manager.divideMessage(message);
            manager.sendMultipartTextMessage(address, null, parts, null, null);
        } catch (Exception e) {
            Log.e("AutoPaySms", "Respond-via-message failed", e);
        }
    }
}
