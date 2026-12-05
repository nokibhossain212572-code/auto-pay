package com.autopaypro.smsrelay

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import androidx.work.Data
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager

class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val prefs = context.getSharedPreferences("relay", Context.MODE_PRIVATE)
        if (!prefs.getBoolean("configured", false)) return
        val messages = Telephony.Sms.Intents.getMessagesFromIntent(intent)
        if (messages.isEmpty()) return
        val body = messages.joinToString("") { it.messageBody ?: "" }
        val address = messages.firstOrNull()?.originatingAddress.orEmpty()
        val method = when {
            Regex("(?i)nagad").containsMatchIn(address + " " + body) -> "Nagad"
            Regex("(?i)bkash|bKash").containsMatchIn(address + " " + body) -> "bKash"
            else -> return
        }
        val lower = body.lowercase()
        if (!(lower.contains("received") || lower.contains("cash in"))) return
        val data = Data.Builder()
            .putString("raw_message", body)
            .putString("sender", address)
            .putString("payment_method", method)
            .build()
        val request = OneTimeWorkRequestBuilder<SmsForwardWorker>().setInputData(data).build()
        WorkManager.getInstance(context).enqueue(request)
    }
}
