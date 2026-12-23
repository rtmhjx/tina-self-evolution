package net.tina.mobile;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** Projection exists only after the Android system's explicit consent for this session. */
public final class ScreenCaptureService extends Service {
    static final String START = "net.tina.mobile.SCREEN_START", STOP = "net.tina.mobile.SCREEN_STOP", PEEK = "net.tina.mobile.SCREEN_PEEK";
    static final String RESULT = "result", DATA = "data", ONE_SHOT = "one_shot";
    private static final String CHANNEL = "coo_screen_reading_v1";
    private static volatile boolean active;
    private static volatile String status = "未开启";
    static boolean active() { return active; }
    static String status() { return status; }
    private final AtomicBoolean uploading = new AtomicBoolean();
    private final AtomicBoolean peekPending = new AtomicBoolean();
    private boolean oneShot, stopping, nativeOnly;
    private ExecutorService network;
    private HandlerThread thread;
    private Handler worker;
    private ScreenReadingSettings screenSettings;
    private Settings.Connection connection;
    private String deviceId;
    private final String sessionId = java.util.UUID.randomUUID().toString();
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private int width, height, density;
    private long lastPublished;
    private int[] previous;
    private volatile boolean running;
    private final Runnable sample = new Runnable() {
        @Override public void run() {
            if (!running) return;
            try { sampleFrame(); } catch (Exception error) { status = "画面采样失败，正在重试"; }
            if (running) worker.postDelayed(this, nativeOnly ? 300L : oneShot || peekPending.get() ? 300L : screenSettings.adaptive() ? Math.min(2000L, screenSettings.seconds() * 1000L) : Math.min(5000L, screenSettings.seconds() * 1000L));
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        DiagnosticLog.get(this).record(DiagnosticLog.Event.SCREEN, DiagnosticLog.Action.START, DiagnosticLog.Result.STARTED);
        NotificationManager nm = (NotificationManager)getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "屏幕感知", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("正在按你选择的频率观察屏幕；随时可关闭"); nm.createNotificationChannel(channel);
        screenSettings = new ScreenReadingSettings(this);
        network = Executors.newSingleThreadExecutor();
        thread = new HandlerThread("coo-screen-sampling"); thread.start(); worker = new Handler(thread.getLooper());
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) { stopSelf(); return START_NOT_STICKY; }
        if (PEEK.equals(intent.getAction()) && running) {
            peekPending.set(true); worker.removeCallbacks(sample); worker.post(sample);
            status = "正在看一眼";
            return START_NOT_STICKY;
        }
        if (!START.equals(intent.getAction()) || running) return START_NOT_STICKY;
        Intent data = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(DATA, Intent.class) : intent.getParcelableExtra(DATA);
        int result = intent.getIntExtra(RESULT, Activity.RESULT_CANCELED);
        Settings settings = new Settings(this);
        if (result != Activity.RESULT_OK || data == null || settings.endpoint().isEmpty()) { status = "未取得屏幕授权或尚未连接 Coo"; stopSelf(); return START_NOT_STICKY; }
        connection = settings.connection(); deviceId = settings.deviceId(); oneShot = intent.getBooleanExtra(ONE_SHOT, false);
        nativeOnly = !oneShot && intent.getBooleanExtra("native_only", settings.worldCapture() && !connection.publicRelay);
        peekPending.set(oneShot);
        try {
            Notification n = notification();
            if (Build.VERSION.SDK_INT >= 34) startForeground(122, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            else startForeground(122, n);
            MediaProjectionManager pm = (MediaProjectionManager)getSystemService(MEDIA_PROJECTION_SERVICE);
            projection = pm.getMediaProjection(result, data);
            if (projection == null) throw new IllegalStateException("projection unavailable");
            projection.registerCallback(new MediaProjection.Callback() { @Override public void onStop() { if (!stopping) { status = "系统已结束屏幕共享"; stopSelf(); } } }, worker);
            running = true; active = true; status = "屏幕共享已开启，正在准备画面";
            worker.post(() -> { try { configureDisplay(); worker.postDelayed(sample, oneShot ? 900L : 0L); } catch (Exception error) { status = "无法创建屏幕画面"; stopSelf(); } });
            if (oneShot) worker.postDelayed(() -> { if (running && peekPending.get() && !uploading.get()) { status = "没有取得屏幕画面"; notifyPeek(status); stopSelf(); } }, 10000);
        } catch (Exception error) { status = "无法启动屏幕共享"; stopSelf(); }
        return START_NOT_STICKY;
    }
    private Notification notification() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, ScreenCaptureService.class).setAction(STOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).putExtra("open_screen", true), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_tina).setContentTitle(oneShot ? "奶coo · 看一眼" : "奶coo · 屏幕感知开启")
                .setContentText(oneShot ? "正在取得一次画面" : "正在观察手机画面；点击返回设置").setOngoing(true).setContentIntent(open)
                .setVisibility(Notification.VISIBILITY_PRIVATE).addAction(new Notification.Action.Builder(null, "停止读屏", stop).build()).build();
    }
    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (worker != null && running) worker.post(() -> { try { configureDisplay(); } catch (Exception error) { status = "屏幕尺寸更新失败"; } });
    }
    @SuppressWarnings("deprecation") private void configureDisplay() {
        DisplayMetrics metrics = new DisplayMetrics();
        ((WindowManager)getSystemService(WINDOW_SERVICE)).getDefaultDisplay().getRealMetrics(metrics);
        double scale = Math.min(1.0, 1280.0 / Math.max(metrics.widthPixels, metrics.heightPixels));
        int w = Math.max(1, (int)Math.round(metrics.widthPixels * scale)), h = Math.max(1, (int)Math.round(metrics.heightPixels * scale));
        if (reader != null && w == width && h == height) return;
        ImageReader next = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
        if (display == null) display = projection.createVirtualDisplay("奶coo 屏幕感知", w, h, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, next.getSurface(), null, worker);
        else { display.resize(w, h, metrics.densityDpi); display.setSurface(next.getSurface()); }
        ImageReader old = reader; reader = next; width = w; height = h; density = metrics.densityDpi; previous = null;
        if (old != null) old.close();
    }
    private void sampleFrame() throws Exception {
        if (reader == null || nativeOnly && !NativeCaptureBroker.requested("screen") && !peekPending.get()) return;
        Image image = reader.acquireLatestImage();
        if (image == null) return;
        Bitmap bitmap = null, padded = null, small = null;
        try {
            Image.Plane plane = image.getPlanes()[0];
            int rowPixels = plane.getRowStride() / plane.getPixelStride();
            padded = Bitmap.createBitmap(rowPixels, height, Bitmap.Config.ARGB_8888);
            padded.copyPixelsFromBuffer(plane.getBuffer());
            bitmap = Bitmap.createBitmap(padded, 0, 0, width, height);
            small = Bitmap.createScaledBitmap(bitmap, 32, 32, true);
            int[] pixels = new int[32 * 32]; small.getPixels(pixels, 0, 32, 0, 0, 32, 32);
            double difference = 1;
            if (previous != null) {
                long sum = 0;
                for (int i = 0; i < pixels.length; i++) {
                    int a = pixels[i], b = previous[i];
                    sum += Math.abs(((a >> 16) & 255) - ((b >> 16) & 255));
                    sum += Math.abs(((a >> 8) & 255) - ((b >> 8) & 255));
                    sum += Math.abs((a & 255) - (b & 255));
                }
                difference = sum / (pixels.length * 3.0 * 255.0);
            }
            previous = pixels;
            if (NativeCaptureBroker.requested("screen")) {
                ByteArrayOutputStream frame = new ByteArrayOutputStream(); bitmap.compress(Bitmap.CompressFormat.JPEG, 75, frame);
                NativeCaptureBroker.frame(this, "screen", frame.toByteArray(), Instant.now().toString());
            }
            if (nativeOnly && !peekPending.get()) { status = "World 设备会话已授权 · 按请求供给一帧"; return; }
            long now = SystemClock.elapsedRealtime();
            long interval = ScreenCadence.intervalMs(screenSettings.seconds(), screenSettings.adaptive(), difference, ScreenTouchService.recent());
            boolean isPeek = peekPending.get();
            if (isPeek || lastPublished == 0 || now - lastPublished >= interval) {
                if (!uploading.compareAndSet(false, true)) return;
                if (isPeek) peekPending.set(false);
                ByteArrayOutputStream bytes = new ByteArrayOutputStream(); bitmap.compress(Bitmap.CompressFormat.JPEG, 75, bytes);
                byte[] jpeg = bytes.toByteArray();
                String captured = Instant.now().toString(); boolean proactive = isPeek || screenSettings.proactive();
                lastPublished = now;
                network.execute(() -> {
                    try {
                        if (running) upload(jpeg, captured, proactive, isPeek);
                    } catch (Exception error) { status = isPeek ? "看一眼失败：无法连接 Coo" : "连接 Coo 失败，稍后重试"; }
                    finally {
                        uploading.set(false);
                        if (isPeek) notifyPeek(status);
                        if (oneShot) stopSelf();
                        else if (peekPending.get() && running) worker.post(sample);
                    }
                });
            }
        } finally {
            image.close();
            if (small != null && small != bitmap) small.recycle();
            if (bitmap != null && bitmap != padded) bitmap.recycle();
            if (padded != null) padded.recycle();
        }
    }
    private void upload(byte[] jpeg, String captured, boolean proactive, boolean peek) throws Exception {
        JSONObject body = new JSONObject().put("device_id", deviceId).put("session_id", sessionId).put("captured_at", captured).put("mime", "image/jpeg")
                .put("data", Base64.encodeToString(jpeg, Base64.NO_WRAP)).put("proactive", proactive).put("peek", peek);
        if (connection.publicRelay) {
            PublicRelayClient relay = new PublicRelayClient(new Settings(this), connection);
            try {
                relay.discover();
                JSONObject response = relay.request("POST", "/v1/screen", body);
                status = screenResultStatus(response, peek);
                return;
            } finally { relay.close(); }
        }
        HttpURLConnection request = CooHttp.open(connection, "/v1/screen");
        try {
            request.setRequestMethod("POST"); request.setInstanceFollowRedirects(false); request.setConnectTimeout(5000); request.setReadTimeout(10000);
            request.setRequestProperty("Authorization", "Bearer " + connection.token()); request.setRequestProperty("Content-Type", "application/json"); request.setDoOutput(true);
            try (OutputStream out = request.getOutputStream()) { out.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            if (request.getResponseCode() / 100 != 2) throw new IllegalStateException("screen upload unavailable");
            JSONObject response;
            try (java.io.InputStream in = request.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) { byte[] buffer = new byte[4096]; int count; while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count); response = new JSONObject(out.toString(StandardCharsets.UTF_8.name())); }
            status = screenResultStatus(response, peek);
        } finally { request.disconnect(); }
    }
    private static String screenResultStatus(JSONObject response, boolean peek) {
        if (response.optBoolean("peek_queued")) return "看一眼已排队，等待 Coo 处理";
        if (response.optBoolean("proactive_delivered")) return "画面已交给 Coo 主动处理";
        if (response.optBoolean("model_accepts_image", true)) return "画面已更新，等待按需查看";
        return peek ? "当前模型不支持图片，未能看一眼" : "画面已更新；当前模型不支持图片";
    }
    private void notifyPeek(String message) {
        new Handler(getMainLooper()).post(() -> android.widget.Toast.makeText(getApplicationContext(), message, android.widget.Toast.LENGTH_SHORT).show());
    }
    @Override public void onDestroy() {
        DiagnosticLog.get(this).record(DiagnosticLog.Event.SCREEN, DiagnosticLog.Action.STOP, DiagnosticLog.Result.STOPPED);
        NativeCaptureBroker.stopped("screen");
        stopping = true; running = false; active = false;
        if (oneShot) status = "持续读屏未开启 · " + status;
        else if (!"系统已结束屏幕共享".equals(status)) status = "已关闭";
        if (worker != null) worker.post(() -> { if (display != null) display.release(); if (reader != null) reader.close(); if (projection != null) projection.stop(); });
        if (thread != null) thread.quitSafely();
        if (network != null) {
            Settings.Connection old = connection; String oldDevice = deviceId;
            if (old != null && oldDevice != null) network.execute(() -> {
                try {
                    String encoded = java.net.URLEncoder.encode(oldDevice, "UTF-8");
                    if (old.publicRelay) {
                        PublicRelayClient relay = new PublicRelayClient(new Settings(this), old);
                        try { relay.discover(); relay.request("DELETE", "/v1/screen?device_id=" + encoded + "&session_id=" + java.net.URLEncoder.encode(sessionId, "UTF-8"), null); }
                        finally { relay.close(); }
                        return;
                    }
                    HttpURLConnection req = CooHttp.open(old, "/v1/screen?device_id=" + encoded + "&session_id=" + java.net.URLEncoder.encode(sessionId, "UTF-8"));
                    try { req.setRequestMethod("DELETE"); req.setConnectTimeout(3000); req.setReadTimeout(3000); req.setRequestProperty("Authorization", "Bearer " + old.token()); req.getResponseCode(); }
                    finally { req.disconnect(); }
                } catch (Exception ignored) { }
            });
            network.shutdown();
        }
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
