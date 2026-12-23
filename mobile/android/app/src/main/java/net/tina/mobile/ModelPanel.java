package net.tina.mobile;

import android.app.Activity;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/** Changes the connected Coo's own provider & model & thinking effort via /v1/model; never copies a model API key to the phone. */
final class ModelPanel implements AutoCloseable {
    private final int INK, MUTED, GREEN, ON_GREEN, PANEL, DIVIDER;
    private final Activity activity; private final Settings settings;
    private TextView status, detail, live; private Spinner providers, models, efforts; private EditText custom;
    private Button apply; private JSONObject state; private boolean populating, closed, resumed, polling; private int requestGeneration;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable liveTick = new Runnable() { @Override public void run() { if (!closed && resumed) { pollLive(); handler.postDelayed(this, 5000); } } };
    ModelPanel(Activity activity, Settings settings) {
        this.activity = activity; this.settings = settings.managementSettings();
        CooPalette colors = CooAppearance.palette(activity);
        INK = colors.ink; MUTED = colors.muted; GREEN = colors.accent; ON_GREEN = colors.onAccent; PANEL = colors.panel; DIVIDER = colors.divider;
    }
    void attach(LinearLayout body) {
        ScrollView scroll = new ScrollView(activity); scroll.setFillViewport(true);
        LinearLayout page = column(); page.setPadding(dp(2), dp(4), dp(2), dp(24));
        scroll.addView(page);

        LinearLayout statusCard = column();
        statusCard.setPadding(dp(18), dp(16), dp(18), dp(16));
        statusCard.setBackground(cardOutline(PANEL, 22));
        TextView title = text("大语言模型选择", 19, INK);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        statusCard.addView(title);
        TextView badge = text("LLM & Provider Selection · 模型服务商与思考档位", 10, MUTED);
        badge.setTypeface(Typeface.MONOSPACE);
        badge.setPadding(0, dp(2), 0, dp(8));
        statusCard.addView(badge);
        status = text("正在读取 Coo 设置…", 14, GREEN);
        statusCard.addView(status);
        live = text("正在同步当前状态…", 12, MUTED);
        live.setPadding(0, dp(3), 0, 0);
        statusCard.addView(live);
        LinearLayout.LayoutParams scLp = new LinearLayout.LayoutParams(-1, -2);
        scLp.setMargins(0, 0, 0, dp(12));
        page.addView(statusCard, scLp);

        LinearLayout formCard = column();
        formCard.setPadding(dp(18), dp(16), dp(18), dp(18));
        formCard.setBackground(cardOutline(PANEL, 22));
        formCard.addView(fieldLabel("模型服务商\nProvider"));
        providers = spinner(); formCard.addView(providers);
        formCard.addView(fieldLabel("模型列表\nModel"));
        models = spinner(); formCard.addView(models);
        formCard.addView(fieldLabel("手动指定模型编号（可选）\nCustom Model ID"));
        custom = new EditText(activity); custom.setSingleLine(true); custom.setTextColor(INK); custom.setHintTextColor(MUTED);
        custom.setHint("留空则使用上方下拉所选模型"); custom.setTextSize(14);
        custom.setPadding(dp(14), dp(11), dp(14), dp(11)); custom.setBackground(cardOutline(PANEL, 14));
        formCard.addView(custom);
        formCard.addView(fieldLabel("思考强度\nReasoning Effort"));
        efforts = spinner(); formCard.addView(efforts);
        detail = text("", 12, MUTED); detail.setPadding(0, dp(10), 0, dp(12)); formCard.addView(detail);

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        Button refreshBtn = pillButton("刷新列表", false, () -> refresh(selected(providers)));
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(0, dp(46), 1f);
        rlp.setMargins(0, 0, dp(8), 0);
        actions.addView(refreshBtn, rlp);
        apply = pillButton("应用到当前 Coo ↑", true, () -> apply());
        apply.setEnabled(false);
        actions.addView(apply, new LinearLayout.LayoutParams(0, dp(46), 1.35f));
        formCard.addView(actions);
        page.addView(formCard, new LinearLayout.LayoutParams(-1, -2));

        providers.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                if (!populating && state != null && !selected(providers).equals(state.optString("selected_provider"))) refresh(selected(providers));
            }
            @Override public void onNothingSelected(AdapterView<?> parent) { }
        });
        body.addView(scroll, new LinearLayout.LayoutParams(-1, -1));
        refresh(null);
    }
    private static final class Option {
        final String id, title;
        Option(String id, String title) { this.id = id; this.title = title; }
        @Override public String toString() { return title; }
    }
    private String selected(Spinner spinner) { Object item = spinner == null ? null : spinner.getSelectedItem(); return item instanceof Option ? ((Option)item).id : ""; }
    private void options(Spinner spinner, List<Option> values, String selected) {
        ArrayAdapter<Option> adapter = new ArrayAdapter<>(activity, android.R.layout.simple_spinner_item, values);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item); spinner.setAdapter(adapter);
        for (int i = 0; i < values.size(); i++) if (values.get(i).id.equals(selected)) { spinner.setSelection(i); break; }
    }
    private void show(JSONObject data) {
        state = data; populating = true;
        try {
            List<Option> ps = new ArrayList<>(), ms = new ArrayList<>(), es = new ArrayList<>();
            JSONArray source = data.optJSONArray("providers"); boolean ready = false;
            if (source != null) for (int i = 0; i < source.length(); i++) {
                JSONObject item = source.optJSONObject(i); if (item == null) continue;
                String id = item.optString("id"), label = id + (item.optBoolean("active") ? " · 当前" : "") + (!item.optBoolean("ready") ? " · 未配置" : "");
                ps.add(new Option(id, label)); if (id.equals(data.optString("selected_provider"))) ready = item.optBoolean("ready");
            }
            options(providers, ps, data.optString("selected_provider"));
            JSONArray available = data.optJSONArray("models");
            if (available != null) for (int i = 0; i < available.length(); i++) { JSONObject m = available.optJSONObject(i); if (m != null) ms.add(new Option(m.optString("id"), m.optString("name") + "  ·  " + m.optString("id"))); }
            String current = data.optString("model"); boolean hasCurrent = false; for (Option item : ms) if (item.id.equals(current)) hasCurrent = true;
            if (!hasCurrent && !current.isEmpty()) ms.add(0, new Option(current, current));
            options(models, ms, current); custom.setText("");
            JSONArray tiers = data.optJSONArray("efforts");
            if (tiers != null) for (int i = 0; i < tiers.length(); i++) { String id = tiers.optString(i); es.add(new Option(id, effortLabel(id))); }
            options(efforts, es, data.optString("effort"));
            String error = data.optString("model_error", "");
            detail.setText((data.optBoolean("multimodal") ? "当前连接标记为支持图片。" : "当前连接未标记图片能力。") + (error.isEmpty() || "null".equals(error) ? "" : "\n模型列表暂不可用，可手动输入模型 ID；其他思考档位请在电脑 Coo 设置。"));
            status.setText(data.optString("active_provider").equals(data.optString("selected_provider")) ? "当前 Coo · " + current : "已选择连接 · " + data.optString("selected_provider"));
            apply.setEnabled(ready);
        } finally { populating = false; }
    }
    private String effortLabel(String id) {
        switch (id) {
            case "default": return "默认"; case "none": case "off": return "不思考";
            case "minimal": case "low": return "思考 · 快（" + id + "）";
            case "medium": return "思考 · 中等（medium）"; case "high": return "思考 · 标准（high）";
            case "xhigh": return "思考 · 较深（xhigh）"; case "max": case "ultra": return "思考 · 最深（" + id + "）";
            default: return id;
        }
    }
    private void refresh(String provider) {
        if (provider != null && provider.isEmpty()) provider = null;
        request("GET", "/v1/model" + (provider == null ? "" : "?provider=" + android.net.Uri.encode(provider)), null);
    }
    private void apply() {
        if (state == null) return;
        String model = custom.getText().toString().trim(); if (model.isEmpty()) model = selected(models);
        if (model.isEmpty()) { status.setText("请选择或填写模型 ID"); return; }
        try { request("POST", "/v1/model", new JSONObject().put("provider", selected(providers)).put("model", model)
                .put("effort", selected(efforts)).put("revision", state.optString("revision"))); }
        catch (Exception error) { status.setText("无法准备模型设置"); }
    }
    private void request(String method, String path, JSONObject payload) {
        int generation = ++requestGeneration; apply.setEnabled(false); status.setText("正在连接 Coo…");
        Settings.Connection connection = settings.connection();
        new Thread(() -> {
            JSONObject result = null; String error = null;
            try {
                if (connection.endpoint.isEmpty()) throw new IllegalStateException("请先连接 Coo");
                if (connection.cloudDock) {
                    result = CooDockCloudClient.requestJson(activity, connection, method, path, payload);
                } else {
                    HttpURLConnection req = CooHttp.open(connection, path);
                    try {
                        req.setRequestMethod(method); req.setInstanceFollowRedirects(false); req.setConnectTimeout(5000); req.setReadTimeout(30000);
                        req.setRequestProperty("Authorization", "Bearer " + connection.token());
                        if (payload != null) { req.setDoOutput(true); req.setRequestProperty("Content-Type", "application/json"); try (OutputStream out = req.getOutputStream()) { out.write(payload.toString().getBytes(StandardCharsets.UTF_8)); } }
                        boolean ok = req.getResponseCode() / 100 == 2;
                        InputStream stream = ok ? req.getInputStream() : req.getErrorStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                        if (stream != null) try (InputStream in = stream) { byte[] b = new byte[4096]; int n; while ((n = in.read(b)) != -1 && bytes.size() < 262144) bytes.write(b, 0, n); }
                        JSONObject obj = new JSONObject(bytes.toString(StandardCharsets.UTF_8.name()));
                        if (!ok) throw new IllegalStateException(obj.optString("error", "Coo 暂时不可用"));
                        result = obj;
                    } finally { req.disconnect(); }
                }
            } catch (Exception failure) { error = failure.getMessage(); }
            JSONObject value = result; String reason = error;
            activity.runOnUiThread(() -> {
                if (closed || generation != requestGeneration) return;
                if (value != null) show(value);
                else { status.setText(reason == null ? "无法连接 Coo" : reason); apply.setEnabled(state != null); }
            });
        }, "coo-model-settings").start();
    }
    void resume() { if (closed) return; resumed = true; handler.removeCallbacks(liveTick); handler.post(liveTick); }
    void pause() { resumed = false; handler.removeCallbacks(liveTick); }
    private void pollLive() {
        if (polling || settings.endpoint().isEmpty()) return;
        polling = true; Settings.Connection connection = settings.connection();
        new Thread(() -> {
            JSONObject result = null;
            try {
                if (connection.cloudDock) {
                    result = CooDockCloudClient.requestJson(activity, connection, "GET", "/v1/model/status", null);
                } else {
                    HttpURLConnection req = CooHttp.open(connection, "/v1/model/status");
                    try {
                        req.setConnectTimeout(4000); req.setReadTimeout(6000); req.setInstanceFollowRedirects(false); req.setRequestProperty("Authorization", "Bearer " + connection.token());
                        if (req.getResponseCode() / 100 != 2) throw new IllegalStateException();
                        try (InputStream in = req.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                            byte[] b = new byte[1024]; int n; while ((n = in.read(b)) != -1 && out.size() < 32768) out.write(b, 0, n);
                            result = new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
                        }
                    } finally { req.disconnect(); }
                }
            } catch (Exception ignored) { }
            JSONObject value = result;
            activity.runOnUiThread(() -> {
                polling = false; if (closed || !resumed) return;
                if (value == null) { live.setText("暂时无法同步 Coo 当前状态"); return; }
                boolean changed = state != null && value.optString("active_provider").equals(state.optString("selected_provider")) && !value.optString("revision").equals(state.optString("revision"));
                live.setText("正在使用：" + value.optString("model") + " · " + effortLabel(value.optString("effort")) + (changed ? "（已在另一端变更，请刷新）" : ""));
                if (changed) apply.setEnabled(false);
            });
        }, "coo-model-status").start();
    }
    private LinearLayout column() { LinearLayout l = new LinearLayout(activity); l.setOrientation(LinearLayout.VERTICAL); return l; }
    private TextView text(String value, int size, int color) { TextView t = new TextView(activity); t.setText(value); t.setTextSize(size); t.setTextColor(color); return t; }
    private TextView fieldLabel(String value) {
        TextView t = text(value, 13, INK);
        int nl = value.indexOf('\n');
        if (nl > 0) {
            android.text.SpannableString span = new android.text.SpannableString(value);
            span.setSpan(new android.text.style.StyleSpan(Typeface.BOLD), 0, nl, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            span.setSpan(new android.text.style.RelativeSizeSpan(0.75f), nl + 1, value.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            span.setSpan(new android.text.style.ForegroundColorSpan(MUTED), nl + 1, value.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            t.setText(span);
        } else {
            t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        }
        t.setPadding(dp(2), dp(12), dp(2), dp(6));
        return t;
    }
    private Spinner spinner() { Spinner s = new Spinner(activity); s.setPadding(dp(12), dp(8), dp(12), dp(8)); s.setBackground(cardOutline(PANEL, 14)); s.setMinimumHeight(dp(48)); return s; }
    private Button pillButton(String title, boolean primary, Runnable action) {
        Button b = new Button(activity); b.setText(title);
        b.setTextColor(primary ? ON_GREEN : INK);
        b.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        b.setAllCaps(false); b.setGravity(Gravity.CENTER);
        b.setBackground(primary ? round(GREEN, 999) : cardOutline(PANEL, 999));
        b.setOnClickListener(v -> action.run());
        return b;
    }
    private GradientDrawable round(int color, int radius) { GradientDrawable d = new GradientDrawable(); d.setColor(color); d.setCornerRadius(dp(radius)); return d; }
    private GradientDrawable cardOutline(int color, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radius));
        d.setStroke(dp(1), DIVIDER);
        return d;
    }
    private int dp(float n) { return Math.round(n * activity.getResources().getDisplayMetrics().density); }
    @Override public void close() { closed = true; pause(); ++requestGeneration; }
}
