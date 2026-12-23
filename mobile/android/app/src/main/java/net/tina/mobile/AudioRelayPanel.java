package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.text.InputType;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Native audio relay desk: independent from the existing conversation composer. */
final class AudioRelayPanel {
    static final int IMPORT_WAV = 46;
    private final int INK, MUTED, GREEN, PANEL;
    private final Activity activity;
    private final AudioRelayRuntime runtime;
    private final Runnable notificationPermission;
    private TextView state, counts, address;
    private Button power;
    private LinearLayout recent;
    private final AudioRelayRuntime.Observer observer = this::refresh;
    AudioRelayPanel(Activity activity, Runnable notificationPermission) {
        this.activity = activity; this.notificationPermission = notificationPermission;
        CooPalette colors = CooAppearance.palette(activity);
        INK = colors.ink; MUTED = colors.muted; GREEN = colors.accent; PANEL = colors.panel;
        runtime = AudioRelayRuntime.get(activity);
    }
    void attach(LinearLayout parent) {
        ScrollView scroll = new ScrollView(activity);
        LinearLayout page = column(); page.setPadding(0, 0, 0, dp(24)); scroll.addView(page); parent.addView(scroll);
        page.addView(text("四路麦克风中继", 23, INK));
        page.addView(text("ESP32 原音进手机，确认后送往服务器。识别与 Cortico 处理在另一端运行。", 14, MUTED));
        state = text("", 16, GREEN); page.addView(state);
        counts = text("", 14, INK); page.addView(counts);
        power = button("", () -> {
            boolean enable = !runtime.settings().enabled();
            if (!runtime.enable(enable) && enable) toast("系统暂未允许启动，请检查后台设置");
            if (enable) notificationPermission.run();
            refresh();
        }); page.addView(power);
        page.addView(button("暂停接收与上传（保留队列）", () -> { runtime.enable(false); refresh(); }));

        LinearLayout inbound = card("01  外设 → 手机"); page.addView(inbound);
        address = text("", 13, GREEN); address.setTextIsSelectable(true); inbound.addView(address);
        inbound.addView(text("让两组采集端接入手机热点，或让它们与手机位于同一 Wi-Fi。使用上面属于热点或 Wi-Fi 的地址；蜂窝和 VPN 地址不一定能被采集端访问。", 13, MUTED));
        inbound.addView(button("复制外设接线配置", this::copyReceiver));
        inbound.addView(button("导入 SD 卡的 WAV 录音", this::chooseWav));
        inbound.addView(text("两组双声道或单个四声道均可。原声道按原顺序保存，不降噪、不混音。两台采集端各用自己的时钟；传到手机不代表采样同步。", 13, MUTED));

        LinearLayout outbound = card("02  手机 → 音频服务器"); page.addView(outbound);
        outbound.addView(text("音频上传完整 URL", 13, MUTED));
        EditText endpoint = field("由 ASR 适配端提供，可暂留空", false); endpoint.setText(runtime.settings().endpoint()); outbound.addView(endpoint);
        EditText token = field("上游令牌（留空沿用）", true); outbound.addView(token);
        EditText port = field("手机接收端口", false); port.setInputType(InputType.TYPE_CLASS_NUMBER); port.setText(String.valueOf(runtime.settings().port())); outbound.addView(port);
        outbound.addView(button("保存音频接线", () -> {
            try {
                String secret = token.getText().toString().trim();
                if (secret.isEmpty()) secret = runtime.settings().token();
                runtime.configurationChangedBeforeSave();
                runtime.settings().save(endpoint.getText().toString().trim(), secret, Integer.parseInt(port.getText().toString().trim()));
                token.setText(""); runtime.configurationChanged(); refresh();
                toast("音频接线已保存");
            } catch (Exception invalid) { runtime.configurationChanged(); toast("未能保存：检查 URL、端口和令牌"); }
        }));
        outbound.addView(text("这是独立音频接口，不是聊天地址。为空时只接收和存储；服务器必须按 tina-audio/1 返回带片号与 SHA-256 的落盘回执。已绑定目的地的旧片不会被静默改投。", 13, MUTED));
        outbound.addView(button("立即重试未送达片", () -> { runtime.retry(); refresh(); toast("未送达队列已安排重试"); }));
        outbound.addView(button("清理已送达的手机副本", () -> new AlertDialog.Builder(activity)
                .setTitle("清理已确认送达的原音副本？")
                .setMessage("只清理服务器已逐片确认的手机副本；尚未送达的片、服务器文件和 SD 卡原件保持保留。")
                .setNegativeButton("取消", null).setPositiveButton("清理副本", (dialog, which) -> runtime.clearDelivered(this::toast)).show()));

        page.addView(text("近期片段", 19, INK)); recent = column(); page.addView(recent);
        page.addView(text("手机原音缓存上限 512 MiB；空间紧张会清理最早已确认送达的副本。未送达片不删除；若仍放不下便拒收，采集端应继续留存 SD 原件。当前固件仍需接入此协议。", 12, MUTED));
        runtime.addObserver(observer); refresh();
    }
    void close() { runtime.removeObserver(observer); }
    void resume() { runtime.addObserver(observer); refresh(); }
    private void refresh() {
        if (state == null || activity.isDestroyed()) return;
        state.setText(runtime.status());
        power.setText(runtime.settings().enabled() ? runtime.running() ? "停止音频中继" : "重试开启音频中继" : "开启音频中继");
        // A failed foreground launch keeps the user's preference. The button still retries it.
        power.setOnClickListener(view -> {
            boolean wanted = !runtime.running();
            runtime.enable(wanted); if (wanted) notificationPermission.run(); refresh();
        });
        address.setText(runtime.addresses() + "\nPOST /v1/audio/chunks");
        AudioRelayRuntime.Snapshot snapshot = runtime.snapshot();
        if (snapshot == null) {
            counts.setText(runtime.store() != null ? "正在读取队列视图…" : runtime.initializationComplete()
                    ? "队列暂不可用，原音保留" : "正在后台恢复队列，文字对话可继续使用");
            recent.removeAllViews(); return;
        }
        JSONObject stats = snapshot.stats;
        counts.setText(String.format(Locale.ROOT, "排队 %d  ·  重试 %d  ·  已送达 %d\n本机原音 %.1f / 512 MiB",
                stats.optLong("queued"), stats.optLong("failed"), stats.optLong("delivered"), stats.optLong("bytes") / 1048576d));
        recent.removeAllViews();
        List<AudioRelayStore.Entry> entries = snapshot.entries;
        if (entries.isEmpty()) recent.addView(text("等待外设推送，或先导入一片原始 WAV。", 14, MUTED));
        for (AudioRelayStore.Entry entry : entries) {
            LinearLayout item = card(entry.metadata.sourceDeviceId + " · #" + entry.metadata.sequence);
            String names = String.join(" / ", entry.metadata.channelIds);
            String phase = "delivered".equals(entry.state) ? "服务器已确认" : "failed".equals(entry.state) ? "待重试" : "手机已保存";
            item.addView(text(names + "\n" + entry.metadata.sampleRate + " Hz · " + entry.metadata.channelIds.size() + " 声道 · "
                    + String.format(Locale.ROOT, "%.2f MiB", entry.bytes / 1048576d) + "\n" + phase, 14, INK));
            item.addView(text("录音组：" + entry.metadata.recordingId + "\n采集时间：" +
                    ("unknown".equals(entry.metadata.timeBasis) ? "未知（不从文件名猜测）" : entry.metadata.capturedAt)
                    + "\n手机接收：" + entry.receivedAt, 11, MUTED));
            if (entry.error != null && !entry.error.isEmpty()) item.addView(text(entry.error, 12, MUTED));
            item.setOnLongClickListener(view -> {
                try { new AlertDialog.Builder(activity).setTitle("音频来源元数据").setMessage(entry.metadata.toJson().toString(2)
                        + "\n\nchunk_id: " + entry.id + "\nsha256: " + entry.sha256 + "\n上传目的地：" + entry.destination)
                        .setPositiveButton("关闭", null).show(); } catch (Exception ignored) { toast("来源暂不可读"); }
                return true;
            }); recent.addView(item);
        }
    }
    private void copyReceiver() {
        try {
            JSONObject config = new JSONObject().put("protocol", "tina-audio/1").put("receiver_addresses", runtime.addresses())
                    .put("path", "/v1/audio/chunks").put("port", runtime.settings().port()).put("receiver_token", runtime.settings().receiverToken());
            ((ClipboardManager) activity.getSystemService(Activity.CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("ESP32 relay wiring", config.toString(2)));
            toast("外设接线配置已复制（含本机接收令牌）");
        } catch (Exception error) { toast("接线配置暂不可读"); }
    }
    private void chooseWav() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try { activity.startActivityForResult(intent, IMPORT_WAV); } catch (Exception missing) { toast("没有可用的文件选择器"); }
    }
    void importedFiles(Intent result) {
        List<Uri> uris = new ArrayList<>();
        if (result.getClipData() != null) for (int i = 0; i < result.getClipData().getItemCount(); i++) uris.add(result.getClipData().getItemAt(i).getUri());
        else if (result.getData() != null) uris.add(result.getData());
        if (uris.isEmpty()) return;
        LinearLayout fields = column(); fields.setPadding(dp(20), dp(10), dp(20), 0);
        EditText source = field("采集设备，例如 esp32-left", false); source.setText("esp32-sd"); fields.addView(source);
        EditText recording = field("录音组 ID", false); recording.setText(AudioRelayRuntime.newRecordingId()); fields.addView(recording);
        EditText sequence = field("第一片编号", false); sequence.setInputType(InputType.TYPE_CLASS_NUMBER); sequence.setText("0"); fields.addView(sequence);
        EditText names = field("可选声道名，以英文逗号分隔", false); fields.addView(names);
        fields.addView(text("WAV 自动读取声道与采样率。片号按文件选择器返回顺序编号；采集时间记为未知，各文件帧位置独立从 0 起，不据此推断录制先后或跨设备同步。", 13, MUTED));
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("导入 " + uris.size() + " 片原音")
                .setView(fields).setNegativeButton("取消", null).setPositiveButton("原样入队", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            try {
                String device = source.getText().toString().trim(), group = recording.getText().toString().trim();
                long first = Long.parseLong(sequence.getText().toString().trim());
                if (device.isEmpty() || group.isEmpty() || first < 0 || first > Long.MAX_VALUE - uris.size()) throw new IllegalArgumentException();
                dialog.dismiss();
                runtime.importWav(uris, device, group, first, names.getText().toString(), this::toast);
                toast("正在后台导入原音");
            } catch (Exception invalid) { toast("请填写设备、录音组和有效片号"); }
        })); dialog.show();
    }
    private TextView text(String value, int size, int color) {
        TextView label = new TextView(activity); label.setText(value); label.setTextSize(size); label.setTextColor(color);
        label.setPadding(0, dp(6), 0, dp(6)); label.setLineSpacing(dp(2), 1.05f); return label;
    }
    private LinearLayout card(String title) {
        LinearLayout card = column(); GradientDrawable shape = new GradientDrawable(); shape.setColor(PANEL); shape.setCornerRadius(dp(16)); card.setBackground(shape);
        card.setPadding(dp(14), dp(10), dp(14), dp(10)); LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.setMargins(0, dp(10), 0, dp(6)); card.setLayoutParams(p);
        TextView heading = text(title, 15, GREEN); heading.setTypeface(Typeface.DEFAULT, Typeface.BOLD); card.addView(heading); return card;
    }
    private EditText field(String hint, boolean secret) {
        EditText field = new EditText(activity); field.setSingleLine(); field.setTextSize(14); field.setTextColor(INK); field.setHintTextColor(MUTED); field.setHint(hint);
        field.setInputType(InputType.TYPE_CLASS_TEXT | (secret ? InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_TEXT_VARIATION_NORMAL)); return field;
    }
    private Button button(String title, Runnable action) {
        Button button = new Button(activity); button.setText(title); button.setTextSize(14); button.setAllCaps(false); button.setTextColor(GREEN);
        button.setBackgroundColor(android.graphics.Color.TRANSPARENT); button.setMinHeight(dp(46)); button.setOnClickListener(view -> action.run()); return button;
    }
    private LinearLayout column() { LinearLayout column = new LinearLayout(activity); column.setOrientation(LinearLayout.VERTICAL); return column; }
    private int dp(int value) { return Math.round(activity.getResources().getDisplayMetrics().density * value); }
    private void toast(String value) { if (!activity.isDestroyed()) Toast.makeText(activity, value, Toast.LENGTH_LONG).show(); }
}
