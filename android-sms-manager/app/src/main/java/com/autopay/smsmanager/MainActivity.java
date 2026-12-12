package com.autopay.smsmanager;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.role.RoleManager;
import android.content.Intent;
import android.os.Build;
import android.telephony.SmsManager;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.Telephony;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import android.view.View;
import android.widget.*;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;
import org.json.JSONObject;
import org.json.JSONArray;
import java.text.DateFormat;
import java.util.Date;
import java.util.LinkedHashMap;

public class MainActivity extends Activity {
    private EditText pairCode;
    private TextView state, count, history, diagnostics;
    private LinearLayout smsList, requestList;
    private TextView requestSummary;
    private Switch listener;
    private volatile boolean serverRefreshInProgress = false;
    private long lastServerRefreshAt = 0L;
    private long lastInboxRescanAt = 0L;
    private boolean updatingSwitch = false;
    private static final int SMS_PERMISSION = 41;
    private ScrollView mainScroll;
    private SwipeRefreshLayout pullRefresh;
    private View heroSection, requestsSection, warningSection;
    private View pairingSection, listenerSection, statusSection, diagnosticsSection, inboxSection, historySection;
    private final TextView[] navItems = new TextView[6];
    private int currentPage = 0;
    private long lastInboxUiRefreshAt = 0L;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final int ink = Color.rgb(16, 31, 54);
    private final int muted = Color.rgb(105, 121, 143);
    private final int green = Color.rgb(0, 153, 112);
    private final int page = Color.rgb(239, 244, 250);

    private void syncRequestMonitor() {
        boolean active = getSharedPreferences("settings", MODE_PRIVATE)
            .getBoolean("listener_enabled", false) && TokenVault.get(this) != null;
        Intent service = new Intent(this, RequestMonitorService.class);
        if (active) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(service);
            else startService(service);
        } else {
            stopService(service);
        }
    }

    private void scheduleBackgroundInboxScan() {
        BackgroundScanScheduler.ensureScheduled(this);
    }

    private int dp(float n) { return (int)(n * getResources().getDisplayMetrics().density + 0.5f); }

    private GradientDrawable shape(int color, int stroke) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(21));
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    private LinearLayout column() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    private LinearLayout card(LinearLayout parent) {
        LinearLayout c = column();
        c.setPadding(dp(18), dp(18), dp(18), dp(18));
        c.setBackground(shape(Color.WHITE, Color.rgb(226, 233, 242)));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2);
        p.bottomMargin = dp(14);
        parent.addView(c, p);
        return c;
    }

    private TextView text(String value, float size, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(value);
        t.setTextSize(size);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return t;
    }

    private void gap(LinearLayout parent, int height) {
        View v = new View(this);
        parent.addView(v, new LinearLayout.LayoutParams(1, dp(height)));
    }

    private Button styledButton(LinearLayout parent, String label, boolean primary) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(15);
        b.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        b.setTextColor(primary ? Color.WHITE : ink);
        b.setBackground(shape(primary ? green : Color.rgb(239, 243, 247), 0));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, dp(50));
        p.topMargin = dp(10);
        parent.addView(b, p);
        return b;
    }

    private EditText styledField(LinearLayout parent, String hint) {
        EditText e = new EditText(this);
        e.setSingleLine(true);
        e.setTextSize(15);
        e.setTextColor(ink);
        e.setHintTextColor(muted);
        e.setHint(hint);
        e.setPadding(dp(13), 0, dp(13), 0);
        e.setBackground(shape(Color.rgb(248, 250, 252), Color.rgb(224, 231, 238)));
        parent.addView(e, new LinearLayout.LayoutParams(-1, dp(52)));
        return e;
    }

    private final Runnable liveRefresh = new Runnable() {
        @Override public void run() {
            if (history != null) {
                long now = System.currentTimeMillis();
                // Do not repeatedly query the entire SMS Inbox while the UI is idle.
                // The SMS broadcast receiver and periodic worker handle new/background SMS.
                if (currentPage == 0 && now - lastInboxUiRefreshAt >= 30000L) {
                    lastInboxUiRefreshAt = now;
                    loadInbox();
                }
                if ((currentPage == 3 || currentPage == 5) && diagnostics != null)
                    diagnostics.setText(runtimeDiagnostic());
                if (currentPage == 4) history.setText(SmsQueue.historyText(MainActivity.this));
                if (TokenVault.get(MainActivity.this) != null && now - lastServerRefreshAt >= 15000L)
                    refreshData();
                uiHandler.postDelayed(this, 10000);
            }
        }
    };

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        buildUi();
        loadSettings();
        scheduleBackgroundInboxScan();
        syncRequestMonitor();
        SmsQueue.migrateLegacyQueue(this);
        boolean smsAlreadyAllowed = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;
        if (smsAlreadyAllowed) ensureNotificationPermission();
        diagnostics.setText(runtimeDiagnostic());
        history.setText(SmsQueue.historyText(this));
        handleNotificationIntent(getIntent());
        handleSendIntent(getIntent());
        showFirstRunSetup();
    }

    @Override protected void onResume() {
        super.onResume();
        if (history != null) {
            uiHandler.removeCallbacks(liveRefresh);
            uiHandler.post(liveRefresh);
            syncRequestMonitor();
            if (TokenVault.get(this) != null) refreshData();
        }
    }


    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleNotificationIntent(intent);
        handleSendIntent(intent);
    }

    private void requestDefaultSmsRole() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            toast("এই Android সংস্করণে Default SMS নির্বাচন Settings থেকে করতে হবে");
            return;
        }
        RoleManager roles = getSystemService(RoleManager.class);
        if (roles == null || !roles.isRoleAvailable(RoleManager.ROLE_SMS)) {
            toast("এই ফোনে SMS Role পাওয়া যাচ্ছে না");
            return;
        }
        if (roles.isRoleHeld(RoleManager.ROLE_SMS)) {
            toast("Auto Pay ইতিমধ্যে Default SMS App");
            return;
        }
        startActivityForResult(roles.createRequestRoleIntent(RoleManager.ROLE_SMS), 82);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 82) {
            if (resultCode == RESULT_OK) toast("Auto Pay Default SMS App হয়েছে");
            else toast("Default SMS নির্বাচন করা হয়নি");
        }
    }

    private void handleNotificationIntent(Intent intent) {
        if (intent == null || !"com.autopay.smsmanager.OPEN_CONVERSATION".equals(intent.getAction())) return;
        String address = intent.getStringExtra("open_sms_address");
        if (address == null || address.trim().isEmpty()) return;
        showPage(0);
        uiHandler.postDelayed(() -> openConversation(address), 180);
        SmsNotification.clear(this, address);
    }

    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 44);
        }
    }

    private void handleSendIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SENDTO.equals(intent.getAction())) return;
        android.net.Uri uri = intent.getData();
        String number = uri == null ? "" : uri.getSchemeSpecificPart();
        EditText message = new EditText(this);
        message.setHint("আপনার SMS লিখুন");
        message.setMinLines(3);
        new AlertDialog.Builder(this).setTitle("নতুন SMS: " + number).setView(message)
            .setNegativeButton("বাতিল", null)
            .setPositiveButton("পাঠান", (dialog, which) -> {
                String body = message.getText().toString().trim();
                if (number.isEmpty() || body.isEmpty()) { toast("নম্বর ও SMS লিখুন"); return; }
                try {
                    SmsManager manager = SmsManager.getDefault();
                    java.util.ArrayList<String> parts = manager.divideMessage(body);
                    manager.sendMultipartTextMessage(number, null, parts, null, null);
                    toast("SMS পাঠানোর অনুরোধ দেওয়া হয়েছে");
                } catch (Exception e) { toast("SMS পাঠানো যায়নি: " + e.getMessage()); }
            }).show();
    }

    @Override protected void onPause() {
        uiHandler.removeCallbacks(liveRefresh);
        super.onPause();
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        mainScroll = scroll;
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(page);
        LinearLayout root = column();
        root.setPadding(dp(16), dp(7), dp(16), dp(18));
        scroll.addView(root);
        LinearLayout shell = column();
        shell.setBackgroundColor(page);
        pullRefresh = new SwipeRefreshLayout(this);
        pullRefresh.setColorSchemeColors(green, Color.rgb(14, 77, 86));
        pullRefresh.setOnRefreshListener(() -> {
            if (TokenVault.get(this) != null) refreshData();
            if (currentPage == 0) {
                loadInbox();
                lastInboxUiRefreshAt = System.currentTimeMillis();
            }
            diagnostics.setText(runtimeDiagnostic());
            uiHandler.postDelayed(() -> {
                if (pullRefresh != null) pullRefresh.setRefreshing(false);
            }, 1400);
        });
        pullRefresh.addView(scroll, new SwipeRefreshLayout.LayoutParams(-1, -1));
        shell.addView(pullRefresh, new LinearLayout.LayoutParams(-1, 0, 1));
        HorizontalScrollView navScroll = new HorizontalScrollView(this);
        navScroll.setHorizontalScrollBarEnabled(false);
        navScroll.setFillViewport(true);
        navScroll.setBackgroundColor(Color.WHITE);
        LinearLayout nav = new LinearLayout(this);
        nav.setGravity(Gravity.CENTER_VERTICAL);
        nav.setPadding(dp(4), dp(5), dp(4), dp(5));
        addNav(nav, "SMS", 0);
        addNav(nav, "Pairing", 1);
        addNav(nav, "Forward", 2);
        addNav(nav, "Status", 3);
        addNav(nav, "More", 4);
        addNav(nav, "Requests", 5);
        navScroll.addView(nav, new HorizontalScrollView.LayoutParams(-2, -1));
        shell.addView(navScroll, new LinearLayout.LayoutParams(-1, dp(58)));
        setContentView(shell);
        ViewCompat.setOnApplyWindowInsetsListener(shell, (view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
            view.setPadding(0, bars.top, 0, bars.bottom);
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(shell);
        getWindow().setStatusBarColor(Color.rgb(10, 31, 61));
        getWindow().setNavigationBarColor(Color.WHITE);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);

        LinearLayout hero = column();
        hero.setPadding(dp(18), dp(12), dp(18), dp(13));
        GradientDrawable heroBg = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[]{Color.rgb(10, 31, 61), Color.rgb(14, 77, 86), Color.rgb(0, 117, 91)});
        heroBg.setCornerRadius(dp(26));
        hero.setBackground(heroBg);
        LinearLayout.LayoutParams hp = new LinearLayout.LayoutParams(-1, -2);
        hp.bottomMargin = dp(10);
        root.addView(hero, hp);
        heroSection = hero;
        LinearLayout brandRow = new LinearLayout(this);
        brandRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView logo = text("A", 22, Color.WHITE, true);
        logo.setGravity(Gravity.CENTER);
        logo.setBackground(shape(Color.rgb(0, 174, 130), 0));
        brandRow.addView(logo, new LinearLayout.LayoutParams(dp(42), dp(42)));
        LinearLayout brandText = column();
        brandText.setPadding(dp(11), 0, 0, 0);
        brandText.addView(text("AUTO PAY", 12, Color.rgb(175, 239, 218), true));
        brandText.addView(text("PAYMENT AUTOMATION", 9, Color.rgb(216, 235, 244), true));
        brandRow.addView(brandText);
        hero.addView(brandRow);
        gap(hero, 7);
        TextView title = text("SMS", 23, Color.WHITE, true);
        hero.addView(title);
        TextView subtitle = text("Auto Pay Messages", 11, Color.rgb(218, 229, 236), false);
        subtitle.setPadding(0, dp(7), 0, 0);
        subtitle.setLineSpacing(dp(2), 1f);
        hero.addView(subtitle);
        

        LinearLayout requestsCard = card(root);
        requestsSection = requestsCard;
        requestsCard.addView(text("Mini App Add Balance Requests", 18, ink, true));
        TextView requestHint = text("Mini App-এ Submit করা Request এখানে স্বয়ংক্রিয়ভাবে দেখা যাবে।", 12, muted, false);
        requestHint.setPadding(0, dp(4), 0, dp(8));
        requestsCard.addView(requestHint);
        LinearLayout requestHead = new LinearLayout(this);
        requestHead.setGravity(Gravity.CENTER_VERTICAL);
        requestSummary = text("Request লোড হচ্ছে…", 13, green, true);
        requestHead.addView(requestSummary, new LinearLayout.LayoutParams(0, -2, 1));
        TextView refreshRequests = text("Refresh", 13, green, true);
        refreshRequests.setOnClickListener(v -> refreshData());
        requestHead.addView(refreshRequests);
        requestsCard.addView(requestHead);
        requestList = column();
        requestsCard.addView(requestList);

        LinearLayout inbox = card(root);
        inboxSection = inbox;
        LinearLayout inboxHead = new LinearLayout(this);
        inboxHead.setGravity(Gravity.CENTER_VERTICAL);
        inboxHead.addView(text("Messages", 21, ink, true), new LinearLayout.LayoutParams(0, -2, 1));
        TextView refreshInbox = text("Refresh", 13, green, true);
        refreshInbox.setOnClickListener(v -> loadInbox());
        inboxHead.addView(refreshInbox);
        inbox.addView(inboxHead);
        Button compose = styledButton(inbox, "+ নতুন মেসেজ", true);
        compose.setOnClickListener(v -> composeNewMessage());
        TextView inboxHint = text("আপনার ফোনের SMS কথোপকথন", 12, muted, false);
        inboxHint.setPadding(0, dp(4), 0, dp(9));
        inbox.addView(inboxHint);
        smsList = column();
        inbox.addView(smsList);

        LinearLayout device = card(root);
        pairingSection = device;
        device.addView(text("ডিভাইস সংযোগ", 18, ink, true));
        gap(device, 8);
        state = text("ডিভাইস Pair করা নেই", 14, muted, true);
        state.setPadding(dp(12), dp(11), dp(12), dp(11));
        state.setBackground(shape(Color.rgb(244, 248, 250), 0));
        device.addView(state);
        gap(device, 12);
        device.addView(text("Admin Panel-এর One-time Pairing Code", 13, muted, true));
        gap(device, 5);
        pairCode = styledField(device, "Pairing Code লিখুন");
        Button makeDefault = styledButton(device, "Default SMS App হিসেবে সেট করুন", false);
        makeDefault.setOnClickListener(v -> requestDefaultSmsRole());
        Button pair = styledButton(device, "এই ফোন Pair করুন", true);
        pair.setOnClickListener(v -> pairDevice());

        LinearLayout control = card(root);
        listenerSection = control;
        control.addView(text("SMS Listener", 18, ink, true));
        TextView controlHint = text("নতুন SMS এলে অ্যাপ সঙ্গে সঙ্গে শনাক্ত করে সার্ভারে পাঠানোর চেষ্টা করবে।", 13, muted, false);
        controlHint.setPadding(0, dp(5), 0, dp(12));
        control.addView(controlHint);
        LinearLayout switchRow = new LinearLayout(this);
        switchRow.setGravity(Gravity.CENTER_VERTICAL);
        switchRow.setPadding(dp(12), dp(8), dp(10), dp(8));
        switchRow.setBackground(shape(Color.rgb(242, 248, 245), 0));
        TextView switchLabel = text("SMS গ্রহণ চালু রাখুন", 15, ink, true);
        switchRow.addView(switchLabel, new LinearLayout.LayoutParams(0, -2, 1));
        listener = new Switch(this);
        switchRow.addView(listener);
        control.addView(switchRow);
        listener.setOnCheckedChangeListener((v, checked) -> {
            if (updatingSwitch) return;
            if (checked && checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
                setListener(false);
                ensureSmsPermission();
                state.setText("SMS Permission Allow করুন, তারপর Listener চালু করুন");
                return;
            }
            if (checked && TokenVault.get(this) == null) {
                setListener(false);
                state.setText("আগে Pairing Code দিয়ে ফোন Pair করুন");
                return;
            }
            getSharedPreferences("settings", MODE_PRIVATE).edit().putBoolean("listener_enabled", checked).apply();
            state.setText(checked ? "SMS Listener চালু আছে" : "SMS Listener বন্ধ আছে");
            diagnostics.setText(runtimeDiagnostic());
            syncRequestMonitor();
        });

        LinearLayout stats = card(root);
        statusSection = stats;
        stats.addView(text("সার্ভার স্ট্যাটাস", 18, ink, true));
        count = text("Request তথ্য লোড হচ্ছে…", 15, green, true);
        count.setPadding(0, dp(9), 0, dp(4));
        stats.addView(count);
        TextView policy = text("৫ মিনিটের মধ্যে মিললে স্বয়ংক্রিয় যাচাই | পরে Admin Review", 12, muted, false);
        stats.addView(policy);
        Button refresh = styledButton(stats, "স্ট্যাটাস ও হিস্টোরি রিফ্রেশ", false);
        refresh.setOnClickListener(v -> refreshData());

        LinearLayout diag = card(root);
        diagnosticsSection = diag;
        diag.addView(text("SMS Reception Diagnostics", 18, ink, true));
        TextView diagHint = text("ফোন SMS পেয়েছে কি না এবং কেন কোনো SMS বাদ পড়েছে তা এখানে দেখুন।", 12, muted, false);
        diagHint.setPadding(0, dp(4), 0, dp(10));
        diag.addView(diagHint);
        diagnostics = text("Diagnostics লোড হচ্ছে…", 13, ink, false);
        diagnostics.setPadding(dp(13), dp(13), dp(13), dp(13));
        diagnostics.setBackground(shape(Color.rgb(246, 249, 252), 0));
        diagnostics.setLineSpacing(dp(3), 1f);
        diag.addView(diagnostics);

        LinearLayout hist = card(root);
        historySection = hist;
        hist.addView(text("Payment SMS History", 18, ink, true));
        TextView histHint = text("ফোনে পাওয়া SMS এবং সার্ভারের রেকর্ড", 12, muted, false);
        histHint.setPadding(0, dp(4), 0, dp(10));
        hist.addView(histHint);
        history = text("এখনো কোনো SMS আসেনি", 13, ink, false);
        history.setPadding(dp(13), dp(13), dp(13), dp(13));
        history.setBackground(shape(Color.rgb(246, 249, 252), 0));
        history.setLineSpacing(dp(4), 1f);
        hist.addView(history);

        LinearLayout warning = card(root);
        warningSection = warning;
        warning.setBackground(shape(Color.rgb(255, 249, 235), Color.rgb(245, 226, 184)));
        warning.addView(text("নিরাপত্তা সতর্কতা", 15, Color.rgb(132, 88, 20), true));
        TextView warningText = text("SMS spoof করা সম্ভব। SMS-কে একমাত্র চূড়ান্ত পেমেন্ট প্রমাণ ধরে বড় অঙ্কের অটো-ক্রেডিট করবেন না।", 12, Color.rgb(112, 83, 42), false);
        warningText.setPadding(0, dp(5), 0, 0);
        warning.addView(warningText);
        showPage(0);
    }


    private void addNav(LinearLayout nav, String label, int target) {
        TextView item = text(label, 11, muted, true);
        item.setGravity(Gravity.CENTER);
        item.setSingleLine(true);
        item.setPadding(dp(2), dp(9), dp(2), dp(9));
        item.setBackground(shape(Color.rgb(246, 248, 250), 0));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(76), dp(42));
        lp.setMargins(dp(2), 0, dp(2), 0);
        nav.addView(item, lp);
        navItems[target] = item;
        item.setOnClickListener(v -> showPage(target));
    }


    private void showPage(int target) {
        // Dedicated pages for each bottom navigation destination.
        if (heroSection != null) heroSection.setVisibility(target == 0 ? View.VISIBLE : View.GONE);
        if (requestsSection != null) requestsSection.setVisibility(target == 5 ? View.VISIBLE : View.GONE);
        if (inboxSection != null) inboxSection.setVisibility(target == 0 ? View.VISIBLE : View.GONE);
        if (pairingSection != null) pairingSection.setVisibility(target == 1 ? View.VISIBLE : View.GONE);
        if (listenerSection != null) listenerSection.setVisibility(target == 2 ? View.VISIBLE : View.GONE);
        if (statusSection != null) statusSection.setVisibility(target == 3 ? View.VISIBLE : View.GONE);
        if (diagnosticsSection != null) diagnosticsSection.setVisibility(target == 3 ? View.VISIBLE : View.GONE);
        if (historySection != null) historySection.setVisibility(target == 4 ? View.VISIBLE : View.GONE);
        if (warningSection != null) warningSection.setVisibility(target == 4 ? View.VISIBLE : View.GONE);
        for (int i = 0; i < navItems.length; i++) {
            if (navItems[i] != null) {
                navItems[i].setTextColor(i == target ? green : muted);
                navItems[i].setBackground(shape(i == target ? Color.rgb(226, 245, 238) : Color.rgb(246, 248, 250), 0));
            }
        }
        currentPage = target;
        if (mainScroll != null) mainScroll.scrollTo(0, 0);
        if (target == 0) {
            lastInboxUiRefreshAt = System.currentTimeMillis();
            loadInbox();
        }
        if ((target == 3 || target == 5) && TokenVault.get(this) != null) refreshData();
        if (target == 4 && history != null) history.setText(SmsQueue.historyText(this));
    }

    private void composeNewMessage() {
        EditText number = new EditText(this);
        number.setHint("মোবাইল নম্বর");
        number.setInputType(3);
        new AlertDialog.Builder(this).setTitle("নতুন SMS").setView(number)
            .setNegativeButton("বাতিল", null).setPositiveButton("পরবর্তী", (d, w) -> {
                String address = number.getText().toString().trim();
                if (address.isEmpty()) { toast("নম্বর লিখুন"); return; }
                showComposeDialog(address);
            }).show();
    }

    private void showComposeDialog(String address) {
        EditText body = new EditText(this);
        body.setHint("মেসেজ লিখুন");
        body.setMinLines(3);
        new AlertDialog.Builder(this).setTitle(address).setView(body)
            .setNegativeButton("বাতিল", null)
            .setPositiveButton("পাঠান", (d, w) -> sendSms(address, body.getText().toString())).show();
    }

    private void sendSms(String address, String body) {
        if (address == null || address.trim().isEmpty() || body == null || body.trim().isEmpty()) {
            toast("নম্বর ও মেসেজ লিখুন"); return;
        }
        if (checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.SEND_SMS}, 43); return;
        }
        try {
            SmsManager manager = SmsManager.getDefault();
            java.util.ArrayList<String> parts = manager.divideMessage(body.trim());
            manager.sendMultipartTextMessage(address, null, parts, null, null);
            toast("SMS পাঠানোর অনুরোধ দেওয়া হয়েছে");
        } catch (Exception e) { toast("SMS পাঠানো যায়নি: " + e.getMessage()); }
    }

    private void openConversation(String address) {
        SmsNotification.clear(this, address);
        try {
            android.content.ContentValues readValues = new android.content.ContentValues();
            readValues.put(Telephony.Sms.READ, 1);
            readValues.put(Telephony.Sms.SEEN, 1);
            getContentResolver().update(Telephony.Sms.Inbox.CONTENT_URI, readValues,
                "address = ?", new String[]{address});
        } catch (Exception ignored) {}
        LinearLayout layout = column();
        layout.setPadding(dp(12), dp(8), dp(12), dp(8));
        ScrollView scroller = new ScrollView(this);
        LinearLayout messages = column();
        Cursor c = null;
        try {
            c = getContentResolver().query(Uri.parse("content://sms"),
                new String[]{"address", "body", "date", "type"}, "address = ?",
                new String[]{address}, "date ASC");
            if (c != null) {
                int bodyCol = c.getColumnIndex("body"), dateCol = c.getColumnIndex("date"), typeCol = c.getColumnIndex("type");
                while (c.moveToNext()) {
                    String body = bodyCol >= 0 ? c.getString(bodyCol) : "";
                    long date = dateCol >= 0 ? c.getLong(dateCol) : 0;
                    int type = typeCol >= 0 ? c.getInt(typeCol) : 1;
                    TextView bubble = text((body == null ? "" : body) + "\n" +
                        (date > 0 ? DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(new Date(date)) : ""),
                        14, ink, false);
                    bubble.setPadding(dp(12), dp(9), dp(12), dp(9));
                    bubble.setBackground(shape(type == Telephony.Sms.MESSAGE_TYPE_SENT ? Color.rgb(220, 246, 234) : Color.rgb(240, 244, 249), 0));
                    final String copyBody = body == null ? "" : body;
                    bubble.setOnLongClickListener(v -> {
                        copySmsText(copyBody);
                        return true;
                    });
                    LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(-1, -2);
                    bp.bottomMargin = dp(7);
                    messages.addView(bubble, bp);
                }
            }
        } catch (Exception e) {
            messages.addView(text("Conversation load হয়নি: " + e.getMessage(), 13, muted, false));
        } finally { if (c != null) c.close(); }
        scroller.addView(messages);
        layout.addView(scroller, new LinearLayout.LayoutParams(-1, dp(300)));
        EditText reply = new EditText(this);
        reply.setHint("Reply লিখুন");
        layout.addView(reply);
        new AlertDialog.Builder(this).setTitle(address).setView(layout)
            .setNegativeButton("বন্ধ করুন", null)
            .setPositiveButton("পাঠান", (d, w) -> sendSms(address, reply.getText().toString())).show();
    }

    private void loadInbox() {
        if (smsList == null) return;
        smsList.removeAllViews();
        if (checkSelfPermission(Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) {
            smsList.addView(text("SMS Inbox দেখতে SMS permission Allow করুন।", 14, muted, false));
            return;
        }
        LinkedHashMap<String, String[]> threads = new LinkedHashMap<>();
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(Uri.parse("content://sms/inbox"),
                new String[]{"address", "body", "date"}, null, null, "date DESC LIMIT 250");
            if (cursor != null) {
                int a = cursor.getColumnIndex("address"), b = cursor.getColumnIndex("body"), d = cursor.getColumnIndex("date");
                while (cursor.moveToNext() && threads.size() < 35) {
                    String sender = a >= 0 ? cursor.getString(a) : "Unknown";
                    if (sender == null || sender.trim().isEmpty()) sender = "Unknown";
                    if (!threads.containsKey(sender)) {
                        String body = b >= 0 ? cursor.getString(b) : "";
                        long date = d >= 0 ? cursor.getLong(d) : 0L;
                        threads.put(sender, new String[]{body == null ? "" : body, String.valueOf(date)});
                    }
                }
            }
        } catch (Exception e) {
            smsList.addView(text("Inbox load করা যায়নি: " + e.getMessage(), 13, muted, false));
            return;
        } finally { if (cursor != null) cursor.close(); }
        if (threads.isEmpty()) {
            smsList.addView(text("এখনো কোনো SMS পাওয়া যায়নি", 14, muted, false));
            return;
        }
        for (java.util.Map.Entry<String, String[]> entry : threads.entrySet()) {
            String sender = entry.getKey(), body = entry.getValue()[0];
            long date = 0L;
            try { date = Long.parseLong(entry.getValue()[1]); } catch (Exception ignored) {}
            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(0, dp(10), 0, dp(10));
            TextView avatar = text(sender.substring(0, 1).toUpperCase(), 18, Color.WHITE, true);
            avatar.setGravity(Gravity.CENTER);
            int[] colors = {Color.rgb(80,174,119), Color.rgb(245,184,55), Color.rgb(65,181,205), Color.rgb(165,91,218)};
            avatar.setBackground(shape(colors[Math.abs(sender.hashCode()) % colors.length], 0));
            row.addView(avatar, new LinearLayout.LayoutParams(dp(44), dp(44)));
            LinearLayout detail = column();
            detail.setPadding(dp(12), 0, dp(8), 0);
            detail.addView(text(sender, 15, ink, true));
            TextView preview = text(body.replace("\n", " "), 13, muted, false);
            preview.setMaxLines(2);
            detail.addView(preview);
            row.addView(detail, new LinearLayout.LayoutParams(0, -2, 1));
            row.addView(text(date > 0 ? DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(date)) : "", 11, muted, false));
            row.setOnClickListener(v -> openConversation(sender));
            row.setOnLongClickListener(v -> {
                copySmsText(body);
                return true;
            });
            smsList.addView(row);
            View divider = new View(this);
            divider.setBackgroundColor(Color.rgb(237,241,245));
            smsList.addView(divider, new LinearLayout.LayoutParams(-1, dp(1)));
        }
    }

    private void copySmsText(String value) {
        if (value == null || value.trim().isEmpty()) {
            Toast.makeText(this, "কপি করার মতো SMS নেই", Toast.LENGTH_SHORT).show();
            return;
        }
        android.content.ClipboardManager clipboard =
            (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(android.content.ClipData.newPlainText("SMS", value));
            Toast.makeText(this, "SMS কপি হয়েছে", Toast.LENGTH_SHORT).show();
        }
    }

    private void setListener(boolean value) {
        updatingSwitch = true;
        listener.setChecked(value);
        updatingSwitch = false;
        getSharedPreferences("settings", MODE_PRIVATE).edit().putBoolean("listener_enabled", value).apply();
    }

    private void loadSettings() {
        boolean enabled = getSharedPreferences("settings", MODE_PRIVATE).getBoolean("listener_enabled", false);
        setListener(enabled);
        state.setText(TokenVault.get(this) == null ? "ডিভাইস Pair করা নেই" : "ডিভাইস Pair করা আছে");
    }

    private String runtimeDiagnostic() {
        String permission = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED ? "RECEIVE: GRANTED" : "RECEIVE: DENIED";
        permission += " | READ: " + (checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED ? "GRANTED" : "DENIED");
        String paired = TokenVault.get(this) != null ? "YES" : "NO";
        boolean enabled = getSharedPreferences("settings", MODE_PRIVATE).getBoolean("listener_enabled", false);
        return SmsQueue.diagnostic(this) + "\nSMS Permission: " + permission
            + "\nListener: " + (enabled ? "ON" : "OFF") + " | Paired: " + paired;
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == SMS_PERMISSION) {
            boolean receive = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;
            boolean read = checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED;
            state.setText(receive && read ? "SMS অনুমতি দেওয়া হয়েছে — Inbox প্রস্তুত" :
                "SMS অনুমতি DENIED — Settings থেকে SMS permission Allow করুন");
            diagnostics.setText(runtimeDiagnostic());
            loadInbox();
            if (receive && read) ensureNotificationPermission();
        } else if (requestCode == 44) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED)
                toast("SMS Notification চালু হয়েছে");
            else toast("Notification permission না দিলে নতুন SMS-এর notification দেখা যাবে না");
        }
    }

    private void showFirstRunSetup() {
        android.content.SharedPreferences prefs = getSharedPreferences("settings", MODE_PRIVATE);
        if (prefs.getBoolean("first_run_setup_shown", false)) return;

        LinearLayout setup = column();
        setup.setPadding(dp(18), dp(8), dp(18), dp(4));
        setup.addView(text("ফোনে Auto Pay প্রস্তুত করুন", 18, ink, true));
        TextView hint = text("প্রথমবারের জন্য প্রয়োজনীয় অনুমতিগুলো দিন। প্রতিটি Allow চাপলে ফোনের নিজস্ব অনুমতি/সেটিংস খুলবে।", 13, muted, false);
        hint.setPadding(0, dp(6), 0, dp(8));
        setup.addView(hint);
        addSetupAction(setup, "SMS Permission", "SMS গ্রহণ ও Inbox পড়ার অনুমতি", 0);
        addSetupAction(setup, "Notification Permission", "নতুন SMS এলে Notification দেখাবে", 1);
        addSetupAction(setup, "Battery Optimization", "Background-এ SMS Forward সচল রাখুন", 2);
        addSetupAction(setup, "Default SMS App", "Auto Pay-কে ফোনের SMS App হিসেবে সেট করুন", 3);

        AlertDialog dialog = new AlertDialog.Builder(this)
            .setView(setup)
            .setPositiveButton("ঠিক আছে", (d, which) -> {})
            .create();
        dialog.setOnDismissListener(d -> prefs.edit().putBoolean("first_run_setup_shown", true).apply());
        dialog.show();
    }

    private void addSetupAction(LinearLayout parent, String title, String detail, int action) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(9), 0, dp(5));
        LinearLayout labels = column();
        labels.addView(text(title, 13, ink, true));
        TextView sub = text(detail, 11, muted, false);
        labels.addView(sub);
        row.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        TextView button = text("Allow", 12, green, true);
        button.setGravity(Gravity.CENTER);
        button.setPadding(dp(13), dp(8), dp(13), dp(8));
        button.setBackground(shape(Color.rgb(226, 245, 238), 18));
        row.addView(button, new LinearLayout.LayoutParams(-2, dp(36)));
        button.setOnClickListener(v -> {
            try {
                if (action == 0) {
                    ensureSmsPermission();
                } else if (action == 1) {
                    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 44);
                    else toast("Notification ইতিমধ্যে Allow আছে");
                } else if (action == 2) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
                        if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                            Intent intent = new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                            intent.setData(Uri.parse("package:" + getPackageName()));
                            startActivity(intent);
                        } else toast("Battery Optimization ছাড় দেওয়া আছে");
                    }
                } else {
                    requestDefaultSmsRole();
                }
            } catch (Exception e) {
                toast("এই সেটিংস খোলা যায়নি: " + e.getMessage());
            }
        });
        parent.addView(row);
    }

    private void ensureSmsPermission() {
        boolean receive = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;
        boolean read = checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED;
        if (!receive || !read) requestPermissions(new String[]{Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS}, SMS_PERMISSION);
        else loadInbox();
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
                    syncRequestMonitor();
                    refreshData();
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
        if (TokenVault.get(this) == null || serverRefreshInProgress) return;
        serverRefreshInProgress = true;
        lastServerRefreshAt = System.currentTimeMillis();
        new Thread(() -> {
            try {
                JSONObject c = ApiClient.get(this, "/api/sms-bridge/requests/count");
                JSONObject submitted = ApiClient.get(this, "/api/sms-bridge/requests/list");
                JSONObject h = ApiClient.get(this, "/api/sms-bridge/history");
                StringBuilder out = new StringBuilder("MINI APP SUBMITTED REQUESTS\n");
                JSONArray requests = submitted.optJSONArray("requests");
                JSONArray displayRequests = requests == null ? new JSONArray() : requests;

                // When a fresh Add Balance request appears, re-read the phone's
                // existing Inbox and replay only SMS matching its exact method,
                // sender and amount. This recovers old payments that were already
                // marked as seen or previously forwarded without a matching request.
                if (requests != null && requests.length() > 0 &&
                    getSharedPreferences("settings", MODE_PRIVATE).getBoolean("listener_enabled", false) &&
                    TokenVault.get(this) != null) {
                    JSONObject latest = requests.optJSONObject(0);
                    if (latest != null) {
                        String requestId = latest.optString("id", "");
                        String status = latest.optString("status", "").toLowerCase(java.util.Locale.ROOT);
                        String previousId = getSharedPreferences("sms_queue", MODE_PRIVATE).getString("last_reconcile_success_request_id", "");
                        if (!requestId.isEmpty() && !requestId.equals(previousId) &&
                            ("pending".equals(status) || "expired".equals(status))) {
                            int matched = SmsReceiver.scanRecentInboxForRequest(this,
                                latest.optString("payment_method", ""),
                                latest.optString("sender_number", ""),
                                latest.optString("requested_amount", ""));
                            // Do not permanently mark a request as scanned when the
                            // matching payment SMS has not arrived in the Inbox yet.
                            if (matched > 0) {
                                getSharedPreferences("sms_queue", MODE_PRIVATE).edit()
                                    .putString("last_reconcile_success_request_id", requestId).apply();
                            }
                        }
                    }
                }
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
                        .append(e.optString("transaction_id")).append("\n\n");
                }
                String result = out.toString();
                String diagnostic = runtimeDiagnostic();
                runOnUiThread(() -> {
                    count.setText("Active Requests: " + c.optInt("active_requests")
                        + "  |  Admin Review: " + c.optInt("awaiting_verification"));
                    renderMiniAppRequests(displayRequests);
                    history.setText(result);
                    diagnostics.setText(diagnostic);
                });
            } catch (Exception e) {
                String diagnostic = runtimeDiagnostic();
                runOnUiThread(() -> {
                    diagnostics.setText(diagnostic + "\nAPI Refresh Error: " + e.getMessage());
                    if (requestSummary != null && requestList != null && requestList.getChildCount() == 0)
                        requestSummary.setText("Request লোড হয়নি — Pairing / Internet পরীক্ষা করুন");
                });
            } finally {
                serverRefreshInProgress = false;
            }
        }, "refresh-data").start();
    }

    private void renderMiniAppRequests(JSONArray requests) {
        if (requestList == null) return;
        requestList.removeAllViews();
        int active = 0;
        int total = 0;
        if (requests != null) {
            for (int i = 0; i < requests.length() && i < 30; i++) {
                JSONObject r = requests.optJSONObject(i);
                if (r == null) continue;
                total++;
                String status = r.optString("status", "unknown");
                if ("pending".equalsIgnoreCase(status) &&
                    parseDateMillis(r.optString("expires_at")) > System.currentTimeMillis()) active++;
                LinearLayout item = column();
                item.setPadding(dp(12), dp(11), dp(12), dp(11));
                item.setBackground(shape(Color.rgb(246, 249, 252), Color.rgb(232, 237, 243)));
                TextView title = text(r.optString("payment_method", "Payment") + "  |  Tk " +
                    r.optString("requested_amount", "0"), 15, ink, true);
                item.addView(title);
                TextView details = text("Sender: " + r.optString("sender_number", "—") +
                    "\nStatus: " + requestStatusLabel(status) +
                    "\nসময়: " + formatRequestTime(r.optString("created_at")) +
                    (r.optString("transaction_id").isEmpty() ? "" : "\nTrxID: " + r.optString("transaction_id")),
                    12, muted, false);
                details.setPadding(0, dp(5), 0, 0);
                item.addView(details);
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                lp.bottomMargin = dp(8);
                requestList.addView(item, lp);
            }
        }
        if (requestList.getChildCount() == 0)
            requestList.addView(text("এখনো Mini App থেকে কোনো Add Balance Request আসেনি।", 13, muted, false));
        requestSummary.setText(active + " টি Active Request  •  মোট " + total + " টি");
    }

    private long parseDateMillis(String value) {
        try { return java.time.OffsetDateTime.parse(value).toInstant().toEpochMilli(); }
        catch (Exception ignored) {
            try { return java.time.Instant.parse(value).toEpochMilli(); }
            catch (Exception ignoredAgain) { return 0L; }
        }
    }

    private String formatRequestTime(String value) {
        long at = parseDateMillis(value);
        return at > 0 ? DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(new Date(at)) : "সময় পাওয়া যায়নি";
    }

    private String requestStatusLabel(String status) {
        if ("pending".equalsIgnoreCase(status)) return "অপেক্ষমাণ";
        if ("successful".equalsIgnoreCase(status)) return "সফল";
        if ("expired".equalsIgnoreCase(status)) return "সময় শেষ";
        if ("rejected".equalsIgnoreCase(status)) return "বাতিল";
        return status;
    }

    private void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_LONG).show(); }
}
