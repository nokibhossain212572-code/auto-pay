package com.autopay.smsmanager;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.widget.*;
import org.json.JSONObject;
import org.json.JSONArray;

public class MainActivity extends Activity {
    private EditText pairCode;
    private TextView state, count, history, diagnostics;
    private Switch listener;
    private static final int SMS_PERMISSION = 41;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final Runnable liveRefresh = new Runnable() {
        @Override public void run() {
            if (history != null) {
                history.setText(SmsQueue.historyText(MainActivity.this));
                diagnostics.setText(runtimeDiagnostic());
                uiHandler.postDelayed(this, 3000);
            }
        }
    };

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        buildUi();
        loadSettings();
        SmsQueue.migrateLegacyQueue(this);
        ensureSmsPermission();
        diagnostics.setText(runtimeDiagnostic());
        history.setText(SmsQueue.historyText(this));
    }

    @Override protected void onResume() {
        super.onResume();
        if (history != null) {
            uiHandler.removeCallbacks(liveRefresh);
            uiHandler.post(liveRefresh);
            if (TokenVault.get(this) != null) refreshData();
        }
    }

    @Override protected void onPause() {
        uiHandler.removeCallbacks(liveRefresh);
        super.onPause();
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(28, 32, 28, 32);
        scroll.addView(root);
        setContentView(scroll);

        TextView title = new TextView(this);
        title.setText("Auto Pay SMS Manager");
        title.setTextSize(24);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        state = new TextView(this);
        state.setText("ডিভাইস Pair করা নেই");
        state.setPadding(0, 18, 0, 12);
        root.addView(state);

        pairCode = field(root, "Admin থেকে পাওয়া One-time Pairing Code");
        Button pair = button(root, "এই ফোন Pair করুন");
        pair.setOnClickListener(v -> pairDevice());

        TextView info = new TextView(this);
        info.setText("একই ফোনে bKash ও Nagad-এর SMS এলে এই অ্যাপ সেগুলো নিরাপদে সার্ভারে পাঠাবে।");
        info.setTextSize(15);
        info.setPadding(0, 16, 0, 16);
        root.addView(info);

        listener = new Switch(this);
        listener.setText("SMS Listener ON/OFF");
        root.addView(listener);
        listener.setOnCheckedChangeListener((v, checked) -> {
            getSharedPreferences("settings", MODE_PRIVATE).edit().putBoolean("listener_enabled", checked).apply();
            state.setText(checked ? "SMS Listener চালু" : "SMS Listener বন্ধ");
            if (checked) {
                if (checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
                    listener.setChecked(false);
                    getSharedPreferences("settings", MODE_PRIVATE).edit().putBoolean("listener_enabled", false).apply();
                    ensureSmsPermission();
                    state.setText("SMS অনুমতি দিন, তারপর Listener ON করুন");
                } else if (TokenVault.get(this) == null) {
                    listener.setChecked(false);
                    getSharedPreferences("settings", MODE_PRIVATE).edit().putBoolean("listener_enabled", false).apply();
                    state.setText("আগে Admin Pairing Code দিয়ে ফোন Pair করুন");
                }
            }
        });

        count = new TextView(this);
        count.setText("৫ মিনিটের মধ্যে মিললে Auto Credit | পরে Admin Review");
        count.setTextSize(18);
        count.setPadding(0, 22, 0, 8);
        root.addView(count);

        TextView diagTitle = new TextView(this);
        diagTitle.setText("SMS Delivery Diagnostics");
        diagTitle.setTextSize(17);
        diagTitle.setPadding(0, 16, 0, 4);
        root.addView(diagTitle);
        diagnostics = new TextView(this);
        diagnostics.setTextSize(14);
        diagnostics.setPadding(0, 4, 0, 12);
        root.addView(diagnostics);

        Button refresh = button(root, "Request Count ও History Refresh");
        refresh.setOnClickListener(v -> refreshData());
        history = new TextView(this);
        history.setText("History এখানে দেখা যাবে");
        history.setPadding(0, 12, 0, 20);
        root.addView(history);

        TextView warning = new TextView(this);
        warning.setText("সতর্কতা: SMS spoof করা সম্ভব। SMS-কে একমাত্র চূড়ান্ত পেমেন্ট প্রমাণ ধরে বড় অঙ্কের অটো-ক্রেডিট চালু করবেন না।");
        warning.setTextSize(13);
        warning.setPadding(0, 20, 0, 0);
        root.addView(warning);
    }

    private EditText field(LinearLayout r, String hint) {
        EditText e = new EditText(this);
        e.setHint(hint);
        r.addView(e);
        return e;
    }

    private Button button(LinearLayout r, String text) {
        Button b = new Button(this);
        b.setText(text);
        r.addView(b);
        return b;
    }

    private void loadSettings() {
        var p = getSharedPreferences("settings", MODE_PRIVATE);
        listener.setChecked(p.getBoolean("listener_enabled", false));
        state.setText(TokenVault.get(this) == null ? "ডিভাইস Pair করা নেই" : "ডিভাইস Pair করা আছে");
    }

    private String runtimeDiagnostic() {
        String permission = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED ? "GRANTED" : "DENIED";
        String paired = TokenVault.get(this) != null ? "YES" : "NO";
        boolean enabled = getSharedPreferences("settings", MODE_PRIVATE).getBoolean("listener_enabled", false);
        return SmsQueue.diagnostic(this) + "\\nSMS Permission: " + permission
            + "\\nListener: " + (enabled ? "ON" : "OFF") + " | Paired: " + paired;
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == SMS_PERMISSION) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            state.setText(granted ? "SMS অনুমতি দেওয়া হয়েছে — এখন Pair করে Listener ON করুন" :
                "SMS অনুমতি DENIED — Settings থেকে SMS permission Allow করুন");
            diagnostics.setText(runtimeDiagnostic());
        }
    }

    private void ensureSmsPermission() {
        if (checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{Manifest.permission.RECEIVE_SMS}, SMS_PERMISSION);
    }

    private void pairDevice() {
        String code = pairCode.getText().toString().trim();
        if (code.isEmpty()) { toast("Pairing Code দিন"); return; }
        state.setText("Pair হচ্ছে...");
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("code", code);
                body.put("device_name", "Auto Pay SMS Manager");
                JSONObject response = ApiClient.post(this, "/api/sms-bridge/pair", body, false);
                TokenVault.save(this, response.getString("device_token"));
                runOnUiThread(() -> {
                    state.setText("ডিভাইস সফলভাবে Pair হয়েছে");
                    pairCode.setText("");
                    toast("Pair সফল");
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    state.setText("Pair ব্যর্থ: " + e.getMessage());
                    toast("Pair ব্যর্থ");
                });
            }
        }, "device-pair").start();
    }

    private void refreshData() {
        new Thread(() -> {
            try {
                // WorkManager delivers queued SMS independently in the background.
                JSONObject c = ApiClient.get(this, "/api/sms-bridge/requests/count");
                JSONObject submitted = ApiClient.get(this, "/api/sms-bridge/requests/list");
                JSONObject h = ApiClient.get(this, "/api/sms-bridge/history");
                StringBuilder out = new StringBuilder("MINI APP SUBMITTED REQUESTS\n");
                JSONArray requests = submitted.optJSONArray("requests");
                if (requests != null) for (int i = 0; i < requests.length(); i++) {
                    JSONObject r = requests.optJSONObject(i);
                    out.append(r.optString("status")).append(" | ")
                        .append(r.optString("payment_method")).append(" | Tk ")
                        .append(r.optString("requested_amount")).append(" | ")
                        .append(r.optString("sender_number")).append("\n");
                    if (!r.optString("transaction_id").isEmpty()) out.append("TrxID: ").append(r.optString("transaction_id")).append("\n");
                }
                out.append("\nRECEIVED SMS HISTORY\n");
                JSONArray events = h.optJSONArray("events");
                if (events != null) for (int i = 0; i < events.length(); i++) {
                    JSONObject e = events.optJSONObject(i);
                    out.append(e.optString("status")).append(" | ")
                        .append(e.optString("payment_method")).append(" | Tk ")
                        .append(e.optString("amount")).append(" | ")
                        .append(e.optString("sender_number")).append("\nTrxID: ")
                        .append(e.optString("transaction_id")).append("\\n\\n");
                }
                String result = out.length() == 0 ? SmsQueue.historyText(this) : out.toString();
                String diagnostic = SmsQueue.diagnostic(this);
                runOnUiThread(() -> {
                    count.setText("Active Requests: " + c.optInt("active_requests")
                        + " | Admin Review: " + c.optInt("awaiting_verification"));
                    history.setText(result);
                    diagnostics.setText(diagnostic);
                });
            } catch (Exception e) {
                String diagnostic = SmsQueue.diagnostic(this);
                runOnUiThread(() -> {
                    diagnostics.setText(diagnostic + "\\nAPI Refresh Error: " + e.getMessage());
                    toast("Refresh ব্যর্থ: " + e.getMessage());
                });
            }
        }, "refresh-data").start();
    }

    private void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_LONG).show(); }
}
