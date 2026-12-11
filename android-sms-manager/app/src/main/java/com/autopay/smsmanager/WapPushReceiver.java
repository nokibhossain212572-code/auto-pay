package com.autopay.smsmanager;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** MMS delivery hook. Full MMS decoding/transaction handling is not implemented yet. */
public class WapPushReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        Log.w("AutoPaySms", "MMS received; MMS decoding is not yet supported by this app.");
    }
}
