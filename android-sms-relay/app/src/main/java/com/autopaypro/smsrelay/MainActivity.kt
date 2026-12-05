package com.autopaypro.smsrelay

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.*
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : Activity() {
    private lateinit var url: EditText
    private lateinit var secret: EditText
    private lateinit var status: TextView
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("relay", MODE_PRIVATE)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 28, 24, 24)
            setBackgroundColor(0xFFF5F7F6.toInt())
        }
        fun text(value: String, size: Float = 16f, bold: Boolean = false) = TextView(this).apply {
            text = value; textSize = size; setTextColor(0xFF17352B.toInt())
            if (bold) setTypeface(null, android.graphics.Typeface.BOLD)
            setPadding(0, 8, 0, 8)
        }
        root.addView(text("Auto Pay PRO SMS Relay", 23f, true))
        root.addView(text("bKash ও Nagad-এর পেমেন্ট SMS নিরাপদে Auto Pay PRO সার্ভারে পাঠাবে।", 15f))
        root.addView(text("Webhook URL", 14f, true))
        url = EditText(this).apply {
            setSingleLine(true); hint = "https://.../api/add-balance/sms-webhook"
            setText(prefs.getString("url", "https://auto-pay-pro-api.nokibhossain212572.workers.dev/api/add-balance/sms-webhook"))
        }
        root.addView(url, ViewGroup.LayoutParams(-1, -2))
        root.addView(text("Relay Secret", 14f, true))
        secret = EditText(this).apply {
            setSingleLine(true); hint = "Server secret"; inputType = 129
            setText(prefs.getString("secret", ""))
        }
        root.addView(secret, ViewGroup.LayoutParams(-1, -2))
        val save = Button(this).apply { text = "SAVE SETTINGS" }
        root.addView(save)
        val permission = Button(this).apply { text = "GRANT SMS PERMISSION" }
        root.addView(permission)
        status = text(if (prefs.getBoolean("configured", false)) "Settings saved. SMS relay is ready." else "প্রথমে Secret বসিয়ে Save করুন।", 14f)
        root.addView(status)
        root.addView(text("গুরুত্বপূর্ণ: শুধু নিজের পেমেন্ট গ্রহণকারী ফোনে ব্যবহার করুন। OTP/PIN কখনো এখানে দেবেন না। ফোনে ইন্টারনেট চালু ও অ্যাপের SMS permission অনুমোদিত থাকতে হবে।", 13f))
        save.setOnClickListener {
            val u = url.text.toString().trim()
            val s = secret.text.toString().trim()
            if (!u.startsWith("https://") || s.length < 32) {
                status.text = "সঠিক HTTPS URL এবং server secret দিন (কমপক্ষে ৩২ অক্ষর)।"
            } else {
                prefs.edit().putString("url", u).putString("secret", s).putBoolean("configured", true).apply()
                status.text = "Settings saved. এখন SMS permission দিন।"
            }
        }
        permission.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECEIVE_SMS), 101)
            } else status.text = "SMS permission already granted."
        }
        setContentView(ScrollView(this).apply { addView(root) })
    }
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 101) status.text = if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) "SMS permission granted." else "SMS permission denied."
    }
}
