package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.*;
import org.json.*;
import java.io.*;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/** Coo owns the installed manifests, selected figure and outfit. The phone edits that same state. */
public final class PetWardrobeActivity extends Activity {
    private Settings settings;
    private LinearLayout page, options;
    private TextView status;
    private Spinner figures;
    private JSONObject snapshot;
    private JSONArray packs = new JSONArray();
    private final Map<String, Spinner> axes = new LinkedHashMap<>();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private boolean populating, closed;
    private CooPalette colors;
    private interface Task { JSONObject run(Settings.Connection c) throws Exception; }

    @Override public void onCreate(Bundle saved) {
        setTheme(CooAppearance.isDark(this) ? R.style.AppTheme : R.style.AppThemeLight);
        super.onCreate(saved); settings = new Settings(this).managementSettings(); colors = CooAppearance.palette(this); CooAppearance.applyWindow(this);
        ScrollView scroll = new ScrollView(this); page = new LinearLayout(this); page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(20), dp(16), dp(20), dp(28)); page.setBackgroundColor(colors.background); scroll.addView(page); setContentView(scroll);
        page.addView(button("‹ 返回", this::finish)); page.addView(text("角色与装扮", 26));
        page.addView(text("使用 Coo 已安装的角色包和装扮选项。应用后手机与电脑共用外观；两端位置各自保留。", 14));
        status = text("正在读取 Coo…", 13); page.addView(status);
        figures = new Spinner(this); page.addView(figures);
        options = new LinearLayout(this); options.setOrientation(LinearLayout.VERTICAL); page.addView(options);
        page.addView(button("应用外观", this::apply)); page.addView(button("刷新 Coo 角色", this::refresh));
        page.addView(button("导入角色 ZIP 到 Coo", () -> startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .setType("application/zip").addCategory(Intent.CATEGORY_OPENABLE), 41)));
        page.addView(button("移除所选角色包", this::remove));
        page.addView(text("导入、检查、安装和移除均由 Coo 原有角色管理器处理。旧版 World 不支持时请先更新手机通道。", 12));
        figures.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            public void onItemSelected(AdapterView<?> p, View v, int pos, long id) { if (!populating) renderOptions(); }
            public void onNothingSelected(AdapterView<?> p) { }
        });
        refresh();
    }
    private void request(Task task, java.util.function.Consumer<JSONObject> done) {
        Settings.Connection c = settings.connection(); status.setText("正在与 Coo 同步…");
        io.execute(() -> { try { JSONObject value = task.run(c); runOnUiThread(() -> {
            if (closed || !c.endpoint.equals(settings.endpoint())) return;
            status.setText("已收到 Coo 回执"); done.accept(value);
        }); } catch (Exception e) { runOnUiThread(() -> { if (!closed) status.setText("操作未完成：" + e.getMessage()); }); } });
    }
    private JSONObject call(Settings.Connection c, String path, JSONObject body) throws Exception {
        HttpURLConnection r = CooHttp.open(c, path);
        try {
            r.setConnectTimeout(10000); r.setReadTimeout(35000); r.setRequestProperty("Authorization", "Bearer " + c.token());
            if (body != null) { r.setRequestMethod("POST"); r.setDoOutput(true); r.setRequestProperty("Content-Type", "application/json");
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8); r.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = r.getOutputStream()) { out.write(bytes); } }
            int code = r.getResponseCode(); InputStream input = code / 100 == 2 ? r.getInputStream() : r.getErrorStream();
            if (input == null) throw new IOException("Coo HTTP " + code);
            String raw; try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) { copy(in, out); raw = out.toString("UTF-8"); }
            JSONObject result = new JSONObject(raw);
            if (code / 100 != 2) throw new IOException(result.optString("error", "Coo HTTP " + code));
            return result;
        } finally { r.disconnect(); }
    }
    private void refresh() { request(c -> call(c, "/v1/pet/wardrobe", null), this::show); }
    private static String name(Object value) {
        if (value instanceof JSONObject) { JSONObject n = (JSONObject)value; return n.optString("zh", n.optString("en", n.toString())); }
        return value == null || value == JSONObject.NULL ? "" : value.toString();
    }
    private void show(JSONObject value) {
        snapshot = value.optJSONObject("state"); packs = value.optJSONArray("figures"); if (packs == null) packs = new JSONArray();
        List<String> labels = new ArrayList<>(); int selected = 0;
        JSONObject skin = snapshot == null ? null : snapshot.optJSONObject("skin");
        for (int i = 0; i < packs.length(); i++) { JSONObject p = packs.optJSONObject(i); labels.add(name(p.opt("name")));
            if (skin != null && p.optString("id").equals(skin.optString("figure"))) selected = i; }
        populating = true; figures.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels));
        figures.setSelection(selected); populating = false; renderOptions();
        status.setText("已同步 " + packs.length() + " 个角色 · 当前设置来自 Coo");
    }
    private JSONObject pack() { return packs.optJSONObject(figures.getSelectedItemPosition()); }
    private void renderOptions() {
        options.removeAllViews(); axes.clear(); JSONObject p = pack(); if (p == null) return;
        JSONObject skin = snapshot == null ? new JSONObject() : snapshot.optJSONObject("skin"); if (skin == null) skin = new JSONObject();
        JSONArray aa = p.optJSONArray("axes"); if (aa == null) return;
        String[] parts = skin.optString("scheme").split("-"); JSONObject preset = null;
        JSONArray presets = p.optJSONArray("presets");
        if (presets != null) for (int i = 0; i < presets.length(); i++) { JSONObject item = presets.optJSONObject(i); if (item.optString("id").equals(skin.optString("scheme"))) preset = item.optJSONObject("pick"); }
        for (int i = 0; i < aa.length(); i++) {
            JSONObject axis = aa.optJSONObject(i); String id = axis.optString("id"); JSONArray choices = axis.optJSONArray("options");
            if (choices == null || choices.length() == 0) continue;
            String current = "coo".equals(p.optString("id")) ? skin.optString(id) : preset != null ? preset.optString(id) : i < parts.length ? parts[i] : "";
            List<String> labels = new ArrayList<>(); int selected = 0;
            for (int j = 0; j < choices.length(); j++) { JSONObject option = choices.optJSONObject(j); labels.add(name(option.opt("name"))); if (option.optString("id").equals(current)) selected = j; }
            options.addView(text(name(axis.opt("name")), 14)); Spinner picker = new Spinner(this);
            picker.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels)); picker.setSelection(selected);
            options.addView(picker); axes.put(id, picker);
        }
    }
    private void apply() {
        JSONObject pack = pack(); if (pack == null || snapshot == null) return;
        try {
            JSONObject picks = new JSONObject(); JSONArray aa = pack.optJSONArray("axes");
            if (aa != null) for (int i = 0; i < aa.length(); i++) { JSONObject axis = aa.getJSONObject(i); Spinner spinner = axes.get(axis.getString("id"));
                if (spinner != null) picks.put(axis.getString("id"), axis.getJSONArray("options").getJSONObject(spinner.getSelectedItemPosition()).getString("id")); }
            JSONObject body = new JSONObject().put("figure", pack.getString("id")).put("picks", picks).put("expected", snapshot.optJSONObject("skin"));
            request(c -> call(c, "/v1/pet/wardrobe", body), value -> { show(value); notifyOverlayRefresh(); });
        } catch (Exception e) { status.setText("外观选项尚未就绪，请刷新"); }
    }
    private void remove() {
        JSONObject p = pack(); if (p == null) return;
        if (!p.optBoolean("removable")) { status.setText("Coo 内置角色不能移除"); return; }
        new AlertDialog.Builder(this).setTitle("移除这个 Coo 角色包？").setMessage(name(p.opt("name")))
            .setNegativeButton("取消", null).setPositiveButton("移除", (d,w) -> request(c -> call(c, "/v1/pet/remove", new JSONObject().put("id", p.getString("id"))), v -> { refresh(); notifyOverlayRefresh(); })).show();
    }
    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data); if (code != 41 || result != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        request(c -> {
            File file = File.createTempFile("coo-figure-", ".zip", getCacheDir());
            try {
                long count = 0; try (InputStream in = getContentResolver().openInputStream(uri); OutputStream out = new FileOutputStream(file)) {
                    if (in == null) throw new IOException("无法读取文件"); byte[] buf = new byte[65536]; int n;
                    while ((n = in.read(buf)) != -1) { count += n; if (count > 128L * 1024 * 1024) throw new IOException("角色包超过 Coo 的 128 MiB 上限"); out.write(buf,0,n); }
                }
                HttpURLConnection r = CooHttp.open(c,"/v1/pet/import");
                try { r.setRequestMethod("POST"); r.setConnectTimeout(10000); r.setReadTimeout(60000); r.setDoOutput(true);
                    r.setRequestProperty("Authorization","Bearer " + c.token()); r.setRequestProperty("Content-Type","application/zip"); r.setFixedLengthStreamingMode(file.length());
                    try (InputStream in = new FileInputStream(file); OutputStream out = r.getOutputStream()) { copy(in, out); }
                    if (r.getResponseCode() / 100 != 2) throw new IOException("Coo 导入检查未完成：HTTP " + r.getResponseCode());
                    try (InputStream in = r.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) { copy(in, out); return new JSONObject(out.toString("UTF-8")); }
                } finally { r.disconnect(); }
            } finally { file.delete(); }
        }, this::confirmImport);
    }
    private void confirmImport(JSONObject value) {
        JSONArray found = value.optJSONArray("packs"); if (found == null || found.length() == 0) { status.setText("Coo 没有识别到可安装的角色包"); return; }
        String[] labels = new String[found.length()]; boolean[] selected = new boolean[found.length()];
        for (int i=0;i<found.length();i++) { labels[i] = name(found.optJSONObject(i).opt("name")); selected[i] = true; }
        new AlertDialog.Builder(this).setTitle("安装 Coo 检查通过的角色")
            .setMultiChoiceItems(labels, selected, (d,index,on) -> selected[index]=on)
            .setNegativeButton("取消", (d,w) -> request(c -> call(c,"/v1/pet/import/cancel",new JSONObject()), v -> {}))
            .setPositiveButton("安装", (d,w) -> {
                JSONArray dirs = new JSONArray(); for(int i=0;i<found.length();i++)if(selected[i])dirs.put(found.optJSONObject(i).optString("dir"));
                request(c -> call(c,"/v1/pet/import/install",new JSONObject().put("token",value.getString("token")).put("dirs",dirs)), v -> { refresh(); notifyOverlayRefresh(); });
            }).show();
    }
    private void notifyOverlayRefresh() {
        if (!PetOverlayService.isRunning()) return;
        try { startService(new Intent(this, PetOverlayService.class).setAction(PetOverlayService.REFRESH_PREFS)); }
        catch (RuntimeException ignored) { }
    }
    private TextView text(String s,int size) { TextView t = new TextView(this); t.setText(s); t.setTextSize(size); t.setTextColor(colors.ink); t.setPadding(0,dp(8),0,dp(8));return t; }
    private Button button(String s,Runnable action) { Button b = new Button(this);b.setText(s);b.setAllCaps(false);b.setOnClickListener(v->action.run());return b; }
    private static void copy(InputStream in, OutputStream out) throws IOException { byte[] block = new byte[65536]; int n; while ((n=in.read(block))!=-1) out.write(block,0,n); }
    private int dp(int n) { return Math.round(n*getResources().getDisplayMetrics().density); }
    @Override protected void onDestroy() { closed=true;io.shutdown();super.onDestroy(); }
}
