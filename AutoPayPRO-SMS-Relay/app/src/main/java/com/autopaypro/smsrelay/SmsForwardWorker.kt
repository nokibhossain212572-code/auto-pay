package com.autopaypro.smsrelay

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class SmsForwardWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("relay", Context.MODE_PRIVATE)
        val endpoint = prefs.getString("url", "") ?: ""
        val secret = prefs.getString("secret", "") ?: ""
        val raw = inputData.getString("raw_message") ?: return Result.failure()
        val method = inputData.getString("payment_method") ?: return Result.failure()
        val trx = Regex("(?i)(?:TrxID|TxnID)\\s*:?\\s*([A-Z0-9]+)").find(raw)?.groupValues?.get(1) ?: return Result.failure()
        val amount = Regex("(?i)(?:Amount\\s*:\\s*Tk|received\\s+Tk)\\s*([0-9,]+(?:\\.[0-9]{1,2})?)").find(raw)?.groupValues?.get(1)?.replace(",", "") ?: return Result.failure()
        val payer = Regex("(?i)(?:from\\s+|Uddokta\\s*:\\s*)(01[0-9]{9})").find(raw)?.groupValues?.get(1) ?: return Result.failure()
        return try {
            val payload = JSONObject().put("payment_method", method).put("transaction_id", trx)
                .put("amount", amount).put("sender_number", payer).put("payer_number", payer)
                .put("sender", inputData.getString("sender") ?: method).put("raw_message", raw)
            val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"; connectTimeout = 15000; readTimeout = 15000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("x-sms-relay-secret", secret)
            }
            conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            conn.disconnect()
            if (code in 200..299) Result.success() else if (code >= 500 || code == 429) Result.retry() else Result.failure()
        } catch (_: Exception) { Result.retry() }
    }
}
