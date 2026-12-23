package net.tina.mobile;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.Inet4Address;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** One owner for the microphone relay; the text transport and its database are independent. */
final class AudioRelayRuntime {
    interface Observer { void changed(); }
    interface ImportListener { void done(String message); }
    static final class Snapshot {
        final JSONObject stats;
        final List<AudioRelayStore.Entry> entries;
        Snapshot(JSONObject stats, List<AudioRelayStore.Entry> entries) { this.stats = stats; this.entries = entries; }
    }
    private static AudioRelayRuntime instance;
    static synchronized AudioRelayRuntime get(Context context) {
        if (instance == null) instance = new AudioRelayRuntime(context.getApplicationContext());
        return instance;
    }
    /** Observe the existing relay without creating it or touching its queue/worker. */
    static synchronized boolean networkBusy() {
        AudioRelayRuntime value = instance;
        if (value == null || !value.running) return false;
        if (value.receiver != null && value.receiver.hasActiveRequests()) return true;
        if (value.uploader != null && value.uploader.isUploading()) return true;
        Snapshot view = value.snapshot;
        return !value.settings.endpoint().isEmpty() && view != null &&
                (view.stats.optLong("queued") + view.stats.optLong("failed") > 0);
    }
    private final Context context;
    private final AudioRelaySettings settings;
    private volatile AudioRelayStore store;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CopyOnWriteArraySet<Observer> observers = new CopyOnWriteArraySet<>();
    private final ExecutorService imports = Executors.newSingleThreadExecutor();
    private final ExecutorService views = Executors.newSingleThreadExecutor();
    private final AtomicBoolean viewPending = new AtomicBoolean();
    private final AtomicBoolean viewDirty = new AtomicBoolean();
    private volatile Snapshot snapshot;
    private AudioRelayHttpServer receiver;
    private AudioRelayUploader uploader;
    private ScheduledExecutorService pump;
    private volatile boolean running;
    private volatile boolean initializationComplete;
    private volatile boolean startupFailed;
    private boolean startRequested;
    private volatile String status = "音频中继未开启";
    private volatile long generation;
    private AudioRelayRuntime(Context context) {
        this.context = context;
        settings = new AudioRelaySettings(context);
        status = "正在恢复音频队列";
        imports.execute(() -> {
            try {
                AudioRelayStore recovered = new AudioRelayStore(context);
                synchronized (AudioRelayRuntime.this) {
                    store = recovered; initializationComplete = true;
                    if (startRequested && settings.enabled()) start();
                    else publish("音频队列已就绪 · 中继未开启");
                }
            } catch (Exception unavailable) {
                initializationComplete = true;
                startupFailed = true;
                publish("音频队列暂时无法恢复 · 原音文件保留，请检查空间后重新打开 App");
            }
        });
    }
    AudioRelaySettings settings() { return settings; }
    AudioRelayStore store() { return store; }
    Snapshot snapshot() { return snapshot; }
    String status() { return status; }
    boolean running() { return running; }
    boolean initializationComplete() { return initializationComplete; }
    boolean startupFailed() { return startupFailed; }
    void addObserver(Observer observer) { observers.add(observer); }
    void removeObserver(Observer observer) { observers.remove(observer); }
    boolean enable(boolean value) {
        settings.enabled(value);
        if (!value) {
            stop();
            context.stopService(new Intent(context, AudioRelayService.class));
            return true;
        }
        startupFailed = false;
        try {
            context.startForegroundService(new Intent(context, AudioRelayService.class));
            return true;
        } catch (RuntimeException unavailable) {
            publish("系统未允许启动音频中继 · 保留队列，回到 App 再开启");
            return false;
        }
    }
    synchronized void start() {
        startRequested = true;
        if (running || !settings.enabled()) return;
        if (store == null) {
            publish(initializationComplete ? "音频队列暂不可用 · 原音保留，请检查空间后重新打开 App" : "正在恢复音频队列 · 完成后开启中继");
            return;
        }
        long current = ++generation;
        try {
            receiver = new AudioRelayHttpServer(settings.port(), settings.receiverToken(), store, this::notifyChanged);
            receiver.start();
            uploader = new AudioRelayUploader(store, settings, this::notifyChanged);
            running = true;
            pump = Executors.newSingleThreadScheduledExecutor();
            pump.scheduleWithFixedDelay(() -> {
                if (!running || current != generation) return;
                try {
                    AudioRelayUploader active;
                    synchronized (AudioRelayRuntime.this) { active = uploader; }
                    if (active != null) active.uploadOne();
                    if (running && current == generation) {
                        publish(settings.endpoint().isEmpty() ? "正在接收 · 未配置音频上传地址，先存手机" : "正在接收并中继 · 等待服务器逐片确认");
                    }
                } catch (Exception error) {
                    if (running && current == generation) publish("中继暂未完成 · 原音保留在手机，稍后重试");
                }
            }, 0, 250, TimeUnit.MILLISECONDS);
            publish("音频接收入口已开启 · 端口 " + settings.port());
        } catch (Exception failed) {
            stop();
            startupFailed = true;
            publish("无法开启音频入口 · 请检查端口是否被占用，再重新开启");
        }
    }
    synchronized void stop() {
        boolean wasActive = running || receiver != null || uploader != null || pump != null;
        startRequested = false;
        running = false;
        generation++;
        if (receiver != null) { receiver.close(); receiver = null; }
        if (uploader != null) { uploader.close(); uploader = null; }
        if (pump != null) { pump.shutdownNow(); pump = null; }
        if (wasActive) publish("音频中继已停止 · 已收原音与队列保留");
    }
    void configurationChanged() {
        // Close the old uploader before allowing the new destination/credential snapshot to run.
        stop();
        if (settings.enabled()) enable(true);
        notifyChanged();
    }
    void configurationChangedBeforeSave() { stop(); }
    void retry() {
        imports.execute(() -> {
            if (store != null) store.retryFailed();
            notifyChanged();
        });
    }
    void clearDelivered(ImportListener listener) {
        imports.execute(() -> {
            try { store.deleteDelivered(); finish(listener, "已清理服务器确认送达的手机副本；未送达的原音保留"); }
            catch (Exception error) { finish(listener, "清理未完成，队列保留"); }
            notifyChanged();
        });
    }
    void importWav(List<Uri> uris, String source, String group, long firstSequence, String channels, ImportListener listener) {
        final List<Uri> chosen = new ArrayList<>(uris);
        imports.execute(() -> {
            int count = 0;
            String error = "";
            for (Uri uri : chosen) {
                File temporary = null;
                try {
                    temporary = File.createTempFile("audio-import-", ".wav", context.getCacheDir());
                    long length = 0;
                    try (InputStream input = context.getContentResolver().openInputStream(uri);
                         FileOutputStream output = new FileOutputStream(temporary)) {
                        if (input == null) throw new IllegalArgumentException("文件无法读取");
                        byte[] buffer = new byte[32768];
                        int read;
                        while ((read = input.read(buffer)) != -1) {
                            length += read;
                            if (length > AudioRelayStore.MAX_CHUNK_BYTES) throw new IllegalArgumentException("单文件超过 128 MiB，请在采集端切片");
                            output.write(buffer, 0, read);
                        }
                    }
                    AudioPayload.WavInfo info = AudioPayload.readWav(temporary);
                    JSONArray ids = new JSONArray();
                    if (channels.trim().isEmpty()) {
                        for (int i = 1; i <= info.channels; i++) ids.put(source + ":mic" + i);
                    } else {
                        String[] given = channels.split(",", -1);
                        if (given.length != info.channels) throw new IllegalArgumentException("声道名称数与 WAV 实际声道数不符");
                        for (String name : given) ids.put(name.trim());
                    }
                    // SD firmware filenames are not a reliable UTC clock. Preserve this uncertainty.
                    JSONObject metadata = new JSONObject().put("protocol", "tina-audio/1")
                            .put("source_device_id", source).put("recording_id", group)
                            .put("sequence", firstSequence + count).put("start_frame", 0)
                            .put("sample_rate_hz", info.sampleRate).put("channel_ids", ids)
                            .put("format", "wav_pcm_s16le").put("clock_id", "")
                            .put("time_basis", "unknown").put("captured_at", JSONObject.NULL)
                            .put("sequence_basis", "import_order").put("frame_origin", "file_local")
                            .put("capture_alignment", "unknown");
                    try (InputStream input = new FileInputStream(temporary)) { store.accept(AudioChunk.parse(metadata), input, length); }
                    count++;
                    notifyChanged();
                } catch (Exception invalid) {
                    error = invalid instanceof IllegalArgumentException ? invalid.getMessage() : "无法入库，请检查文件、空间或重复片号";
                    break;
                } finally {
                    if (temporary != null) temporary.delete();
                }
            }
            finish(listener, "已导入 " + count + "/" + chosen.size() + " 片原音" + (error.isEmpty() ? "，等待中继" : "；" + error));
        });
    }
    private void finish(ImportListener listener, String text) { main.post(() -> listener.done(text)); }
    static String newRecordingId() { return "sd-" + UUID.randomUUID(); }
    String addresses() {
        List<String> addresses = new ArrayList<>();
        try {
            for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!network.isUp() || network.isLoopback()) continue;
                for (java.net.InetAddress address : Collections.list(network.getInetAddresses())) {
                    if (address instanceof Inet4Address && !address.isLoopbackAddress())
                        addresses.add(network.getName() + "  http://" + address.getHostAddress() + ":" + settings.port());
                }
            }
        } catch (Exception unavailable) { return "本机网络地址暂不可读"; }
        return addresses.isEmpty() ? "尚无局域网地址；先连接同一 Wi-Fi 或开启手机热点" : String.join("\n", addresses);
    }
    private void publish(String text) {
        boolean changed = !text.equals(status);
        status = text;
        if (changed) notifyChanged();
    }
    private void notifyChanged() {
        dispatchChanged();
        requestView();
    }
    private void requestView() {
        viewDirty.set(true);
        if (store == null || !viewPending.compareAndSet(false, true)) return;
        views.execute(() -> {
            try {
                do {
                    viewDirty.set(false);
                    snapshot = new Snapshot(store.stats(), store.recent(30));
                } while (viewDirty.get());
            }
            catch (Exception unavailable) { /* Retain the last readable view; do not mutate originals. */ }
            finally { viewPending.set(false); }
            dispatchChanged();
            if (viewDirty.get()) requestView();
        });
    }
    private void dispatchChanged() { main.post(() -> { for (Observer observer : observers) observer.changed(); }); }
}
