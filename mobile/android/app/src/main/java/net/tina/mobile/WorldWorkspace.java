package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.widget.Button;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;

/**
 * Unified Coopanion-style workspace for CooDock:
 * 1. "worlds": World cards (auto-preloaded built-ins + synced desktop/socket Worlds) with merged [Enable Switch + Internal Schema Settings/Panel + Notification Switch].
 * 2. "market": Extension index and installed state from the selected Cortico host.
 */
final class WorldWorkspace implements AutoCloseable {
    static final int PICK_WORLD = 76;
    private final Activity activity;
    private final Settings settings;
    private final Consumer<String> openBuiltinTab;
    private final String mode;
    private String marketKind = "world";
    private String marketQuery = "";
    private LinearLayout rows;
    private TextView status;
    private boolean closed;
    private int generation;
    private WorldHostClient client;
    private JSONObject cachedConfig;
    private final List<JSONObject> marketItems = new ArrayList<>();
    private final Map<String, JSONObject> installedPackages = new LinkedHashMap<>();
    private String marketDeployment = "";
    private String marketTargetLabel = "";
    private String marketStatus = "";
    private String marketActionNote = "";
    private boolean marketReady;
    private boolean installingExtension;

    WorldWorkspace(Activity activity, Settings settings, LocalStore store, Consumer<String> openBuiltinTab) {
        this(activity, settings, store, openBuiltinTab, "worlds");
    }

    WorldWorkspace(Activity activity, Settings settings, LocalStore store, Consumer<String> openBuiltinTab, String mode) {
        this.activity = activity;
        this.settings = settings.managementSettings();
        this.openBuiltinTab = openBuiltinTab;
        this.mode = mode == null ? "worlds" : mode;
    }

    private int dp(int v) {
        return Math.round(activity.getResources().getDisplayMetrics().density * v);
    }

    private GradientDrawable cardBg(int color, int radiusDp) {
        CooPalette palette = CooAppearance.palette(activity);
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radiusDp));
        d.setStroke(dp(1), palette.divider);
        return d;
    }

    private GradientDrawable pillBg(int color) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(999));
        return d;
    }

    void attach(LinearLayout parent) {
        CooPalette palette = CooAppearance.palette(activity);
        LinearLayout page = new LinearLayout(activity);
        page.setOrientation(LinearLayout.VERTICAL);
        parent.addView(page, new LinearLayout.LayoutParams(-1, -1));

        // 2026 Top Segmented Pill Switcher: [ ▦ 插座卡片 ] [ ✦ 扩展商城 ] [ ⚙ 适配编写器 ]
        LinearLayout segBar = new LinearLayout(activity);
        segBar.setOrientation(LinearLayout.HORIZONTAL);
        segBar.setBackground(cardBg(palette.panel, 999));
        segBar.setPadding(dp(4), dp(4), dp(4), dp(4));
        LinearLayout.LayoutParams segLp = new LinearLayout.LayoutParams(-1, -2);
        segLp.setMargins(0, dp(2), 0, dp(10));
        String[][] topModes = {{"worlds", "▦ 插座卡片"}, {"market", "✦ 扩展商城"}};
        for (String[] m : topModes) {
            final String targetMode = m[0];
            boolean active = targetMode.equals(mode);
            Button pill = new Button(activity);
            pill.setAllCaps(false);
            pill.setText(m[1]);
            pill.setTextSize(12.5f);
            pill.setTypeface(Typeface.DEFAULT, active ? Typeface.BOLD : Typeface.NORMAL);
            pill.setTextColor(active ? palette.onAccent : palette.muted);
            pill.setBackground(active ? pillBg(palette.accent) : pillBg(0x00000000));
            pill.setMinHeight(0);
            pill.setMinimumHeight(0);
            pill.setPadding(0, dp(8), 0, dp(8));
            pill.setOnClickListener(v -> {
                if (!targetMode.equals(mode)) openBuiltinTab.accept(targetMode);
            });
            segBar.addView(pill, new LinearLayout.LayoutParams(0, -2, 1f));
        }
        page.addView(segBar, segLp);

        status = new TextView(activity);
        status.setTextColor(palette.muted);
        status.setTypeface(Typeface.MONOSPACE);
        status.setTextSize(11.5f);
        status.setPadding(dp(6), dp(2), dp(6), dp(8));
        page.addView(status);

        LinearLayout toolbar = new LinearLayout(activity);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setPadding(0, 0, 0, dp(10));

        if ("worlds".equals(mode)) {
            Button refresh = smallButton("↻ 同步主线插座", palette, this::load);
            toolbar.addView(refresh, new LinearLayout.LayoutParams(0, dp(40), 1));

            Button importPkg = smallButton("＋ 导入插座包 (.tgz)", palette, () -> {
                activity.startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), PICK_WORLD);
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(40), 1);
            lp.setMargins(dp(8), 0, 0, 0);
            toolbar.addView(importPkg, lp);
            page.addView(toolbar);
        } else if ("market".equals(mode)) {
            final Map<String, Button> marketTabButtons = new LinkedHashMap<>();
            final Runnable syncMarketTabHighlight = () -> {
                for (Map.Entry<String, Button> entry : marketTabButtons.entrySet()) {
                    boolean active = entry.getKey().equals(marketKind);
                    Button btn = entry.getValue();
                    btn.setBackground(active ? pillBg(palette.accent) : cardBg(palette.panel, 999));
                    btn.setTextColor(active ? palette.onAccent : palette.ink);
                    btn.setTypeface(Typeface.DEFAULT, active ? Typeface.BOLD : Typeface.NORMAL);
                }
            };
            for (String[] item : new String[][]{{"world", "▦ World"}, {"bot", "◈ Bot 拓展"}, {"provider", "⚡ Provider"}}) {
                final String k = item[0];
                Button tabBtn = smallButton(item[1], palette, () -> {
                    marketKind = k;
                    syncMarketTabHighlight.run();
                    load();
                });
                marketTabButtons.put(k, tabBtn);
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(38), 1);
                lp.setMargins(dp(3), 0, dp(3), 0);
                toolbar.addView(tabBtn, lp);
            }
            syncMarketTabHighlight.run();
            page.addView(toolbar);

            // Search bar (检索器)
            LinearLayout searchBox = new LinearLayout(activity);
            searchBox.setOrientation(LinearLayout.HORIZONTAL);
            searchBox.setGravity(Gravity.CENTER_VERTICAL);
            searchBox.setBackground(cardBg(palette.panel, 999));
            searchBox.setPadding(dp(16), dp(4), dp(8), dp(4));
            LinearLayout.LayoutParams sblp = new LinearLayout.LayoutParams(-1, -2);
            sblp.setMargins(0, 0, 0, dp(10));

            final EditText searchInput = new EditText(activity);
            searchInput.setHint("检索扩展名称、包名或功能关键词…");
            searchInput.setTextColor(palette.ink);
            searchInput.setHintTextColor(palette.muted);
            searchInput.setBackgroundColor(0);
            searchInput.setSingleLine(true);
            searchInput.setText(marketQuery);
            searchInput.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                    marketQuery = s == null ? "" : s.toString().trim();
                    renderMarketRows();
                }
                @Override public void afterTextChanged(Editable s) {}
            });
            searchBox.addView(searchInput, new LinearLayout.LayoutParams(0, dp(40), 1));

            Button searchRemoteBtn = smallButton("刷新宿主市场", palette, this::load);
            searchBox.addView(searchRemoteBtn);
            page.addView(searchBox, sblp);
        }

        ScrollView scroll = new ScrollView(activity);
        rows = new LinearLayout(activity);
        rows.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(rows);
        page.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        load();
    }

    private Button smallButton(String title, CooPalette palette, Runnable action) {
        Button b = new Button(activity);
        b.setAllCaps(false);
        b.setText(title);
        b.setTextSize(12.5f);
        b.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        b.setTextColor(palette.ink);
        b.setBackground(cardBg(palette.panel, 999));
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(14), dp(8), dp(14), dp(8));
        b.setOnClickListener(v -> action.run());
        return b;
    }

    private Button accentButton(String title, CooPalette palette, Runnable action) {
        Button b = new Button(activity);
        b.setAllCaps(false);
        b.setText(title);
        b.setTextSize(12.5f);
        b.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        b.setTextColor(palette.onAccent);
        b.setBackground(pillBg(palette.accent));
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(16), dp(8), dp(16), dp(8));
        b.setOnClickListener(v -> action.run());
        return b;
    }

    private void load() {
        int ticket = ++generation;
        client = new WorldHostClient(settings);
        WorldHostClient target = client;
        if ("market".equals(mode)) {
            String kind = marketKind;
            marketReady = false;
            marketDeployment = "";
            marketStatus = "正在读取" + target.targetLabel() + "的扩展市场…";
            marketItems.clear();
            installedPackages.clear();
            renderMarketRows();
            new Thread(() -> {
                try {
                    JSONObject lifecycle = target.local() ? null : target.lifecycle();
                    String deployment = lifecycle == null ? "" : lifecycle.optString("deployment");
                    if (lifecycle != null && (deployment.isEmpty() || !lifecycle.optBoolean("ready"))) {
                        throw new IllegalStateException("电脑尚未就绪，请刷新宿主状态");
                    }
                    JSONObject market = target.searchMarket(kind, deployment);
                    JSONArray hits = market.getJSONArray("hits");
                    JSONArray installed = target.extensions(deployment).getJSONArray("extensions");
                    String bot = "";
                    if (!target.local()) try { bot = target.status(deployment).optString("displayName"); }
                    catch (Exception ignored) { }
                    String targetLabel = bot.isEmpty() ? target.targetLabel() : bot + " · " + target.targetLabel();
                    activity.runOnUiThread(() -> {
                        if (closed || ticket != generation) return;
                        marketDeployment = deployment;
                        marketTargetLabel = targetLabel;
                        marketStatus = market.optBoolean("partial") ? " · 宿主返回部分结果" : "";
                        Map<String, JSONObject> entries = new LinkedHashMap<>();
                        for (int i = 0; i < hits.length(); i++) {
                            JSONObject item = hits.optJSONObject(i);
                            if (item != null && !item.optString("name").isEmpty()) entries.put(item.optString("name"), item);
                        }
                        for (int i = 0; i < installed.length(); i++) {
                            JSONObject item = installed.optJSONObject(i);
                            if (item == null || item.optString("name").isEmpty()) continue;
                            String name = item.optString("name");
                            installedPackages.put(name, item);
                            if (kind.equals(item.optString("kind"))) entries.putIfAbsent(name, item);
                        }
                        marketItems.addAll(entries.values());
                        marketReady = true;
                        renderMarketRows();
                    });
                } catch (Exception error) {
                    activity.runOnUiThread(() -> {
                        if (closed || ticket != generation) return;
                        marketStatus = "无法读取" + target.targetLabel() + "的扩展市场 · " + hostFailure(error);
                        renderMarketRows();
                    });
                }
            }, "coodock-market").start();
            return;
        }
        status.setText("正在同步主线与本机插座的 World 卡片及内部设置…");
        new Thread(() -> {
            JSONObject w = null, cfg = null;
            try { w = target.worlds(); } catch (Exception ignored) { }
            try { cfg = target.configGroups(); } catch (Exception ignored) { }
            final JSONObject fw = w, fcfg = cfg;
            activity.runOnUiThread(() -> {
                if (!closed && ticket == generation) {
                    cachedConfig = fcfg;
                    renderWorlds(fw);
                }
            });
            JSONObject docs = null, prefix = null;
            try { docs = target.prompts(); } catch (Exception ignored) { }
            try { prefix = target.promptPrefix(); } catch (Exception ignored) { }
            final JSONObject prompts = docs, promptPrefix = prefix;
            activity.runOnUiThread(() -> {
                if (!closed && ticket == generation) renderSystemPrompts(prompts, promptPrefix);
            });
        }, "coodock-worlds").start();
    }

    private void renderWorlds(JSONObject data) {
        CooPalette palette = CooAppearance.palette(activity);
        rows.removeAllViews();
        WorldAlertSettings alerts = new WorldAlertSettings(activity);

        addSectionTitle("Coopanion 预装载与随身端侧 World", palette);
        addBuiltinWorldCard("pet", "随身桌宠 · Figure & Overlay",
                "Coopanion 桌宠形象同步、手机悬浮窗、换装与双击互动",
                PetOverlayService.isRunning() || settings.petAutoStart(),
                checked -> {
                    settings.petAutoStart(checked);
                    if (checked && android.provider.Settings.canDrawOverlays(activity)) {
                        activity.startForegroundService(new Intent(activity, PetOverlayService.class));
                    } else if (!checked) {
                        activity.stopService(new Intent(activity, PetOverlayService.class));
                    }
                },
                () -> openBuiltinTab.accept("pet"),
                alerts, palette);

        addBuiltinWorldCard("screen", "屏幕感知 · Screen Capture",
                "向当前主线提供手机屏幕按需抓帧、持续观察与电脑读屏控制",
                ScreenCaptureService.active(),
                checked -> openBuiltinTab.accept("screen"),
                () -> openBuiltinTab.accept("screen"),
                alerts, palette);

        addBuiltinWorldCard("camera", "镜头观察 · Camera World",
                "前后摄像头采样、自适应帧率与主动观察",
                CameraCaptureService.active(),
                checked -> openBuiltinTab.accept("camera"),
                () -> openBuiltinTab.accept("camera"),
                alerts, palette);

        addBuiltinWorldCard("audio", "语音与麦克风中继 · Audio World",
                "随身音频采集、语音唤醒中继与自动朗读",
                new AudioRelaySettings(activity).enabled(),
                checked -> AudioRelayRuntime.get(activity).enable(checked),
                () -> openBuiltinTab.accept("audio"),
                alerts, palette);

        addBuiltinWorldCard("bottle", "漂流瓶 · 海边信箱",
                "Coopanion 官方漂流瓶 World 手机端信箱与捞瓶写信",
                true,
                null,
                () -> openBuiltinTab.accept("bottle"),
                alerts, palette);

        addBuiltinWorldCard("starpost", "星邮与公网 World · Starpost",
                "星邮重要对话及公网独立站点连接",
                true,
                null,
                () -> openBuiltinTab.accept("public_worlds"),
                alerts, palette);

        JSONArray worlds = data != null ? data.optJSONArray("worlds") : null;
        addSectionTitle("主线与插座同步 World (" + ("remote_main".equals(settings.mainTarget()) ? "电脑主线联通" : "手机本机插座") + ")", palette);

        if (worlds != null && worlds.length() > 0) {
            settings.knownWorlds(settings.endpoint(), worlds);
            status.setText("已与主线实时联通 · 共 " + worlds.length() + " 个主线 World + 6 个预装载 World");
            for (int i = 0; i < worlds.length(); i++) {
                JSONObject w = worlds.optJSONObject(i);
                if (w == null) continue;
                addRemoteWorldCard(w, alerts, palette);
            }
        } else {
            Map<String, String> preloaded = settings.knownWorlds();
            status.setText("未取得主线 World 状态 · 仅显示已缓存入口，请刷新");
            for (Map.Entry<String, String> entry : preloaded.entrySet()) {
                if (java.util.Arrays.asList("pet", "screen", "camera", "audio", "bottle", "starpost").contains(entry.getKey())) continue;
                try {
                    JSONObject w = new JSONObject().put("id", entry.getKey()).put("label", entry.getValue()).put("_cached", true);
                    addRemoteWorldCard(w, alerts, palette);
                } catch (Exception ignored) { }
            }
        }
    }

    private void addSectionTitle(String text, CooPalette palette) {
        TextView t = new TextView(activity);
        t.setText(text);
        t.setTextSize(14);
        t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        t.setTextColor(palette.accent);
        t.setPadding(dp(4), dp(14), dp(4), dp(6));
        rows.addView(t);
    }

    private void addBuiltinWorldCard(String id, String title, String desc, boolean isEnabled,
                                     Consumer<Boolean> onToggle, Runnable onOpenInternal,
                                     WorldAlertSettings alerts, CooPalette palette) {
        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(cardBg(palette.panel, 16));
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.setMargins(0, 0, 0, dp(10));

        LinearLayout header = new LinearLayout(activity);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView name = new TextView(activity);
        name.setText(title);
        name.setTextSize(16);
        name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        name.setTextColor(palette.ink);
        header.addView(name, new LinearLayout.LayoutParams(0, -2, 1));

        if (onToggle != null) {
            Switch sw = new Switch(activity);
            sw.setText("启用");
            sw.setTextColor(palette.ink);
            sw.setChecked(isEnabled);
            sw.setOnCheckedChangeListener((b, checked) -> onToggle.accept(checked));
            header.addView(sw);
        }
        card.addView(header);

        TextView sub = new TextView(activity);
        sub.setText(desc);
        sub.setTextSize(13);
        sub.setTextColor(palette.muted);
        sub.setPadding(0, dp(4), 0, dp(10));
        card.addView(sub);

        LinearLayout footer = new LinearLayout(activity);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);

        Switch notifySw = new Switch(activity);
        notifySw.setText("通知与气泡提醒");
        notifySw.setTextSize(12);
        notifySw.setTextColor(palette.muted);
        notifySw.setChecked(alerts.get(id, WorldAlertSettings.ENABLED));
        notifySw.setOnCheckedChangeListener((b, checked) -> alerts.set(id, WorldAlertSettings.ENABLED, checked));
        footer.addView(notifySw, new LinearLayout.LayoutParams(0, -2, 1));

        Button internalBtn = smallButton("内部界面与设置 ▸", palette, onOpenInternal);
        footer.addView(internalBtn);

        card.addView(footer);
        rows.addView(card, lp);
    }

    private void addRemoteWorldCard(final JSONObject world, final WorldAlertSettings alerts, final CooPalette palette) {
        final String id = world.optString("id", world.optString("world_id", "world"));
        final String label = world.optString("label", id);
        final Boolean observedEnabled = authoritativeEnabled(world);
        final boolean enabled = Boolean.TRUE.equals(observedEnabled);

        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(cardBg(palette.panel, 16));
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.setMargins(0, 0, 0, dp(10));

        LinearLayout header = new LinearLayout(activity);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView name = new TextView(activity);
        name.setText(label + "  (" + id + ")");
        name.setTextSize(16);
        name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        name.setTextColor(palette.ink);
        header.addView(name, new LinearLayout.LayoutParams(0, -2, 1));

        final Switch enableSw = new Switch(activity);
        enableSw.setText(observedEnabled == null ? "状态未读取" : enabled ? "已启用" : "已停用");
        enableSw.setTextColor(palette.ink);
        enableSw.setChecked(enabled);
        enableSw.setEnabled(!world.optBoolean("_cached", false) && observedEnabled != null);
        enableSw.setOnCheckedChangeListener((b, checked) -> {
            if (!enableSw.isEnabled()) return;
            enableSw.setEnabled(false); enableSw.setChecked(!checked); enableSw.setText("正在确认…");
            WorldHostClient target = client;
            final int ticket = generation;
            final String endpoint = settings.endpoint();
            new Thread(() -> {
                try {
                    target.enabled(id, checked);
                    JSONArray current = target.worlds().optJSONArray("worlds");
                    JSONObject found = null;
                    if (current != null) for (int i = 0; i < current.length(); i++) {
                        JSONObject entry = current.optJSONObject(i);
                        if (entry != null && id.equals(entry.optString("id", entry.optString("world_id")))) { found = entry; break; }
                    }
                    Boolean actual = found == null ? null : authoritativeEnabled(found);
                    if (actual == null || actual != checked) throw new IllegalStateException("主线尚未确认所选状态");
                    activity.runOnUiThread(() -> {
                        if (closed || ticket != generation || !endpoint.equals(settings.endpoint())) return;
                        settings.setWorldEnabled(id, checked); enableSw.setChecked(checked); enableSw.setText(checked ? "已启用" : "已停用"); enableSw.setEnabled(true);
                    });
                } catch (Exception failure) {
                    activity.runOnUiThread(() -> {
                        if (closed || ticket != generation || !endpoint.equals(settings.endpoint())) return;
                        enableSw.setChecked(!checked); enableSw.setText("状态未确认 · 请刷新"); enableSw.setEnabled(true);
                        Toast.makeText(activity, "主线操作未确认：" + failure.getMessage(), Toast.LENGTH_LONG).show();
                    });
                }
            }, "coodock-world-toggle").start();
        });
        header.addView(enableSw);
        card.addView(header);

        LinearLayout footer = new LinearLayout(activity);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        footer.setPadding(0, dp(8), 0, 0);

        Switch notifySw = new Switch(activity);
        notifySw.setText("允许通知");
        notifySw.setTextSize(12);
        notifySw.setTextColor(palette.muted);
        notifySw.setChecked(alerts.get(id, WorldAlertSettings.ENABLED));
        notifySw.setOnCheckedChangeListener((b, checked) -> alerts.set(id, WorldAlertSettings.ENABLED, checked));
        footer.addView(notifySw, new LinearLayout.LayoutParams(0, -2, 1));

        Button cfgBtn = smallButton("内部设置", palette, () -> openRemoteWorldConfigDialog(world));
        footer.addView(cfgBtn);

        String panelUrl = worldPanelUrl(world);
        boolean builtinPanel = id.contains("bottle") || id.contains("starpost") || "public_worlds".equals(id)
                || java.util.Arrays.asList("pet", "screen", "camera", "audio").contains(id);
        if (builtinPanel || WorldPanelActivity.allowedUrl(panelUrl)) {
            Button panelBtn = smallButton("打开面板", palette, () -> openWorldSurface(id, label, panelUrl));
            LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(-2, dp(40));
            plp.setMargins(dp(6), 0, 0, 0);
            footer.addView(panelBtn, plp);
        }

        card.addView(footer);
        rows.addView(card, lp);
    }

    private static String worldPanelUrl(JSONObject world) {
        String url = world.optString("panel_url");
        if (!url.isEmpty()) return url;
        JSONArray links = world.optJSONArray("links");
        JSONObject first = links == null ? null : links.optJSONObject(0);
        return first == null ? "" : first.optString("href");
    }

    private void openWorldSurface(final String id, final String label, final String url) {
        try {
            if (id.contains("bottle")) { openBuiltinTab.accept("bottle"); return; }
            if (id.contains("starpost") || "public_worlds".equals(id)) { openBuiltinTab.accept("public_worlds"); return; }
            if (java.util.Arrays.asList("pet", "screen", "camera", "audio").contains(id)) { openBuiltinTab.accept(id); return; }
            if (WorldPanelActivity.allowedUrl(url)) client.openPanel(activity, url, label);
        } catch (Exception e) {
            Toast.makeText(activity, "面板暂不可达: " + e.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    private static Boolean authoritativeEnabled(JSONObject world) {
        Object enabled = world.opt("enabled");
        if (enabled instanceof Boolean) return (Boolean) enabled;
        String status = world.optString("status"), state = world.optString("state");
        if ("active".equals(status) || "mounted".equals(status) || "online".equals(state)) return true;
        if ("inactive".equals(status) || "unmounted".equals(status) || "offline".equals(state)) return false;
        return null;
    }

    private void openRemoteWorldConfigDialog(JSONObject world) {
        final String id = world.optString("id", world.optString("world_id", ""));
        final String groupId = "world:" + id;
        WorldHostClient target = client;
        JSONObject currentValues = world.optJSONObject("settings");
        if (cachedConfig != null) {
            JSONArray groups = cachedConfig.optJSONArray("groups");
            if (groups != null) {
                for (int i = 0; i < groups.length(); i++) {
                    JSONObject g = groups.optJSONObject(i);
                    if (g != null && groupId.equals(g.optJSONObject("group") != null ? g.optJSONObject("group").optString("id") : "")) {
                        currentValues = g.optJSONObject("values");
                        break;
                    }
                }
            }
        }
        LinearLayout box = new LinearLayout(activity);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(20), dp(12), dp(20), dp(8));

        EditText jsonEdit = new EditText(activity);
        jsonEdit.setMinLines(4);
        jsonEdit.setText(currentValues != null ? currentValues.toString() : "{}");
        box.addView(jsonEdit);

        AlertDialog.Builder dialog = new AlertDialog.Builder(activity)
                .setTitle(world.optString("label", id) + " · 内部设置 (与电脑同步)")
                .setView(box)
                .setNegativeButton("取消", null);
        if (!target.local() && authoritativeEnabled(world) == Boolean.TRUE) {
            dialog.setNeutralButton("重启此 World", (d, w) -> restartWorld(target, id));
        }
        dialog
                .setPositiveButton("保存", (d, w) -> {
                    try {
                        final JSONObject updated = new JSONObject(jsonEdit.getText().toString());
                        new Thread(() -> {
                            try {
                                if (!target.isCurrent(settings)) throw new IllegalStateException("管理目标已切换");
                                if (target.local()) target.configure(id, updated, new JSONObject(), false);
                                else target.saveConfigGroup(groupId, updated);
                                activity.runOnUiThread(() -> {
                                    Toast.makeText(activity, "设置已同步到主线", Toast.LENGTH_SHORT).show();
                                    load();
                                });
                            } catch (Exception e) {
                                activity.runOnUiThread(() -> Toast.makeText(activity, "设置未同步：" + e.getMessage(), Toast.LENGTH_LONG).show());
                            }
                        }).start();
                    } catch (Exception badJson) {
                        Toast.makeText(activity, "请输入合法 JSON", Toast.LENGTH_SHORT).show();
                    }
                }).show();
    }

    private void restartWorld(WorldHostClient target, String id) {
        new Thread(() -> {
            String result;
            try {
                JSONObject lifecycle = target.lifecycle();
                String deployment = lifecycle.optString("deployment");
                if (deployment.isEmpty() || !lifecycle.optBoolean("ready")) throw new IllegalStateException("电脑尚未就绪");
                if (!target.isCurrent(settings)) throw new IllegalStateException("管理目标已切换");
                if (!target.restartWorld(id, deployment).optBoolean("ok")) throw new IllegalStateException("宿主未确认重启");
                JSONArray worlds = target.worlds(deployment).getJSONArray("worlds");
                boolean active = false;
                for (int i = 0; i < worlds.length(); i++) {
                    JSONObject entry = worlds.optJSONObject(i);
                    if (entry != null && id.equals(entry.optString("id", entry.optString("world_id")))) {
                        active = Boolean.TRUE.equals(authoritativeEnabled(entry));
                        break;
                    }
                }
                result = active ? "已重启并回读到启用状态" : "宿主确认重启，运行状态待确认";
            } catch (Exception failure) {
                result = "重启结果待确认 · " + hostFailure(failure);
            }
            String feedback = result;
            activity.runOnUiThread(() -> {
                if (closed) return;
                Toast.makeText(activity, id + " · " + feedback, Toast.LENGTH_LONG).show();
                if (target.isCurrent(settings)) load();
            });
        }, "coodock-world-restart").start();
    }

    private void renderSystemPrompts(JSONObject prmData, JSONObject prefixData) {
        CooPalette palette = CooAppearance.palette(activity);
        addSectionTitle("System 提示词", palette);
        JSONArray prompts = prmData != null ? prmData.optJSONArray("prompts") : null;
        JSONArray segments = prefixData != null ? prefixData.optJSONArray("segments") : null;
        Map<String, JSONObject> byKey = new LinkedHashMap<>();
        if (prompts != null) {
            for (int i = 0; i < prompts.length(); i++) {
                JSONObject doc = prompts.optJSONObject(i);
                if (doc != null && !doc.optString("key").isEmpty()) byKey.put(doc.optString("key"), doc);
            }
        }
        java.util.Set<String> rendered = new java.util.HashSet<>();
        if (segments != null) {
            for (int i = 0; i < segments.length(); i++) {
                JSONObject seg = segments.optJSONObject(i);
                if (seg == null) continue;
                String srcKey = seg.optString("sourceKey");
                JSONObject doc = srcKey.isEmpty() ? null : byKey.get(srcKey);
                if (doc != null) {
                    if (rendered.add(srcKey)) {
                        addPromptDocCard(srcKey, doc.optString("title", srcKey), doc.optString("content", ""),
                                doc.isNull("revision") ? "" : doc.optString("revision"), palette);
                    }
                } else {
                    String text = seg.optString("text", "");
                    if (!text.trim().isEmpty()) {
                        String key = srcKey.isEmpty() ? ("prefix:" + i) : srcKey;
                        if (rendered.add(key)) {
                            addPromptDocCard(key, seg.optString("title", key), text.trim(), "", palette);
                        }
                    }
                }
            }
        }
        for (Map.Entry<String, JSONObject> entry : byKey.entrySet()) {
            if (rendered.add(entry.getKey())) {
                JSONObject doc = entry.getValue();
                addPromptDocCard(entry.getKey(), doc.optString("title", entry.getKey()),
                        doc.optString("content", ""), doc.isNull("revision") ? "" : doc.optString("revision"), palette);
            }
        }
        if (rendered.isEmpty()) {
            TextView hint = new TextView(activity);
            hint.setText("主线未返回 system 文档");
            hint.setTextColor(palette.muted);
            rows.addView(hint);
        }
    }

    private void addPromptDocCard(final String key, final String title, final String content, final String rev, CooPalette palette) {
        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(cardBg(palette.panel, 14));
        card.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.setMargins(0, dp(6), 0, 0);

        TextView tv = new TextView(activity);
        String name = (key + " " + title).toLowerCase(Locale.ROOT);
        boolean readOnly = rev.trim().isEmpty() || name.contains("seed") || name.contains("constitution");
        tv.setText(title + " (" + key + ")" + (readOnly ? " · 只读" : ""));
        tv.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        tv.setTextColor(palette.ink);
        card.addView(tv);

        TextView preview = new TextView(activity);
        preview.setText(content);
        preview.setMaxLines(4);
        preview.setEllipsize(android.text.TextUtils.TruncateAt.END);
        card.setOnClickListener(v -> preview.setMaxLines(preview.getMaxLines() == 4 ? Integer.MAX_VALUE : 4));
        preview.setTextColor(palette.muted);
        preview.setTextSize(12);
        preview.setPadding(0, dp(4), 0, dp(8));
        card.addView(preview);

        rows.addView(card, lp);
        if (readOnly) return;
        WorldHostClient documentHost = client;
        Button editBtn = smallButton("修改", palette, () -> {
            EditText editor = new EditText(activity);
            editor.setMinLines(8);
            editor.setText(content);
            new AlertDialog.Builder(activity)
                    .setTitle("修改 " + title)
                    .setView(editor)
                    .setNegativeButton("取消", null)
                    .setPositiveButton("保存", (d, w) -> {
                        final String nextText = editor.getText().toString();
                        new Thread(() -> {
                            try {
                                documentHost.savePrompt(key, nextText, rev);
                                activity.runOnUiThread(() -> {
                                    Toast.makeText(activity, "已保存到主线: " + title, Toast.LENGTH_SHORT).show();
                                    load();
                                });
                            } catch (Exception e) {
                                activity.runOnUiThread(() -> Toast.makeText(activity,
                                        "未保存: " + e.getMessage(), Toast.LENGTH_SHORT).show());
                            }
                        }).start();
                    }).show();
        });
        card.addView(editBtn);
    }

    private void renderMarketRows() {
        CooPalette palette = CooAppearance.palette(activity);
        rows.removeAllViews();
        WorldHostClient target = client;
        if (!marketReady || target == null) {
            status.setText(marketStatus + (marketActionNote.isEmpty() ? "" : "\n" + marketActionNote));
            return;
        }
        String deployment = marketDeployment;

        // Direct package install bar
        LinearLayout directBox = new LinearLayout(activity);
        directBox.setOrientation(LinearLayout.HORIZONTAL);
        directBox.setPadding(0, 0, 0, dp(10));
        final EditText pkgInput = new EditText(activity);
        pkgInput.setHint("输入 npm 包名…");
        pkgInput.setTextColor(palette.ink);
        pkgInput.setHintTextColor(palette.muted);
        pkgInput.setSingleLine(true);
        directBox.addView(pkgInput, new LinearLayout.LayoutParams(0, dp(42), 1));
        Button installDirect = smallButton("安装到此目标", palette, () -> {
            final String name = pkgInput.getText().toString().trim();
            if (name.isEmpty()) return;
            confirmMarketInstall(target, deployment, name, null);
        });
        installDirect.setEnabled(!installingExtension);
        directBox.addView(installDirect);
        rows.addView(directBox);

        String q = marketQuery == null ? "" : marketQuery.toLowerCase(Locale.ROOT);
        int shown = 0;
        for (JSONObject item : marketItems) {
            final String pkgName = item.optString("name");
            final String disp = item.optString("displayName", pkgName);
            final String ver = item.optString("version", "");
            final String desc = item.optString("description", "");
            final JSONObject links = item.optJSONObject("links");
            final String home = links == null ? item.optString("homepage", "") : links.optString("repository", links.optString("homepage", ""));
            JSONObject installed = installedPackages.get(pkgName);

            if (!q.isEmpty() && !(pkgName + " " + disp + " " + desc).toLowerCase(Locale.ROOT).contains(q)) {
                continue;
            }
            shown++;

            LinearLayout card = new LinearLayout(activity);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setBackground(cardBg(palette.panel, 16));
            card.setPadding(dp(16), dp(12), dp(16), dp(12));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
            lp.setMargins(0, 0, 0, dp(10));

            TextView title = new TextView(activity);
            title.setText(disp + "  (" + pkgName + (ver.isEmpty() ? "" : " @" + ver) + ")");
            title.setTextSize(15);
            title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
            title.setTextColor(palette.ink);
            card.addView(title);

            if (installed != null) {
                TextView packageStatus = new TextView(activity);
                packageStatus.setText(packageState(installed));
                packageStatus.setTextColor(palette.ink);
                card.addView(packageStatus);
            }

            if (!desc.isEmpty()) {
                TextView sub = new TextView(activity);
                sub.setText(desc);
                sub.setTextSize(13);
                sub.setTextColor(palette.muted);
                sub.setPadding(0, dp(4), 0, dp(8));
                card.addView(sub);
            }

            LinearLayout actions = new LinearLayout(activity);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            if (!matchesInstalled(installed, ver) && (installed == null || !"pending-restart".equals(installed.optString("state")))) {
                Button install = accentButton("安装到此目标", palette, () -> confirmMarketInstall(target, deployment, pkgName, ver));
                install.setEnabled(!installingExtension);
                actions.addView(install);
            }

            if (!home.isEmpty()) {
                Button repoBtn = smallButton("查看仓库", palette, () -> {
                    try { activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(home))); } catch (Exception ignored) { }
                });
                LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(-2, dp(40));
                rlp.setMargins(dp(8), 0, 0, 0);
                actions.addView(repoBtn, rlp);
            }
            card.addView(actions);
            rows.addView(card, lp);
        }
        status.setText(marketTargetLabel + " · " + marketKind.toUpperCase(Locale.ROOT) + " · " + shown + " 项" + marketStatus
                + (marketActionNote.isEmpty() ? "" : "\n" + marketActionNote));
    }

    private void confirmMarketInstall(WorldHostClient target, String deployment, String pkgName, String version) {
        new AlertDialog.Builder(activity).setTitle("安装 " + pkgName)
                .setMessage("目标为 " + marketTargetLabel + "。安装后可能需要重启 Cortico 进程。")
                .setNegativeButton("取消", null)
                .setPositiveButton("安装", (dialog, button) -> installMarketPackage(target, deployment, pkgName, version)).show();
    }

    private void installMarketPackage(WorldHostClient target, String deployment, String pkgName, String version) {
        if (installingExtension || closed || target != client || !marketReady) return;
        if (!target.isCurrent(settings)) { load(); return; }
        installingExtension = true;
        marketActionNote = "正在向此目标安装 " + pkgName;
        renderMarketRows();
        new Thread(() -> {
            String receipt;
            try {
                JSONObject before = target.extension(pkgName, deployment);
                if (matchesInstalled(before, version) || (before != null && "pending-restart".equals(before.optString("state")))) {
                    receipt = packageState(before);
                } else {
                    if (!target.isCurrent(settings)) throw new IllegalStateException("管理目标已切换");
                    JSONObject action = target.installRemoteExtension(pkgName, version, deployment);
                    if (!action.optBoolean("ok")) throw new IllegalStateException("宿主未确认安装");
                    receipt = action.optBoolean("restartRequired") ? "已安装 · 待重启" : "宿主确认安装，正在回读加载状态";
                }
            } catch (Exception e) {
                receipt = "安装结果未确认 · " + hostFailure(e);
            }
            try {
                JSONObject actual = target.extension(pkgName, deployment);
                if (matchesInstalled(actual, version)) receipt = "宿主回读 · " + packageState(actual);
            } catch (Exception ignored) {
                receipt += " · 扩展状态暂不可回读";
            }
            String actionReceipt = receipt;
            activity.runOnUiThread(() -> {
                installingExtension = false;
                if (closed) return;
                marketActionNote = pkgName + " · " + actionReceipt;
                if (!target.isCurrent(settings)) marketActionNote = "原管理目标 · " + marketActionNote;
                load();
            });
        }, "coodock-ext-install").start();
    }

    private static String hostFailure(Exception error) {
        return error instanceof IllegalStateException && error.getMessage() != null ? error.getMessage() : "无法收到宿主状态";
    }

    private static boolean matchesInstalled(JSONObject item, String version) {
        if (item == null || "removed".equals(item.optString("state"))) return false;
        String installed = item.optString("installedVersion", item.optString("version"));
        return version == null || version.isEmpty() || version.equals(installed);
    }

    private static String packageState(JSONObject item) {
        return switch (item.optString("state")) {
            case "pending-restart" -> "已安装 · 待重启";
            case "failed" -> "已安装 · 加载失败";
            case "removed" -> "已卸载 · 待重启移除";
            default -> item.optBoolean("loaded") ? (item.optBoolean("enabled") ? "已加载并启用" : "已加载") : "已安装";
        };
    }

    void importPackage(android.net.Uri uri) {
        WorldHostClient target = client;
        int ticket = generation;
        new Thread(() -> {
            try {
                target.install(activity, uri);
                activity.runOnUiThread(() -> { if (!closed && ticket == generation) load(); });
            } catch (Exception failure) {
                activity.runOnUiThread(() -> { if (!closed && ticket == generation) status.setText("安装未完成；请确认已切换为本机插座主线。"); });
            }
        }, "coodock-world-install").start();
    }

    @Override
    public void close() {
        closed = true;
        generation++;
    }
}
