package net.tina.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.ExifInterface;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Size;
import android.view.Surface;
import android.view.WindowManager;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** User-started camera observation: sparse frames, a local preview and an explicit stop action. */
public final class CameraCaptureService extends Service {
    static final String START = "net.tina.mobile.CAMERA_START", STOP = "net.tina.mobile.CAMERA_STOP";
    static final String SWITCH = "net.tina.mobile.CAMERA_SWITCH", CONTROL = "net.tina.mobile.CAMERA_CONTROL", PATCH = "patch";
    private static final String CHANNEL = "coo_camera_v1";
    private static volatile boolean active;
    private static volatile String state = "未开启";
    private static volatile Bitmap preview;
    static boolean active() { return active; }
    static String status() { return state; }
    static Bitmap preview() { return preview; }

    private final String sessionId = UUID.randomUUID().toString();
    private final AtomicBoolean uploading = new AtomicBoolean();
    private final AtomicBoolean polling = new AtomicBoolean();
    private volatile boolean running, registered;
    private boolean nativeOnly;
    private Settings.Connection connection;
    private String deviceId;
    private CameraSettings config;
    private ExecutorService network;
    private HandlerThread thread;
    private Handler worker;
    private CameraDevice camera;
    private CameraCaptureSession cameraSession;
    private ImageReader reader;
    private int cameraGeneration, sensorDegrees, cameraFacing, decodeSample = 1;
    private long lastPublished;
    private int[] lastPublishedPixels, lastWakePixels;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!running) return;
            if (polling.compareAndSet(false, true)) network.execute(() -> {
                try {
                    if (!running) return;
                    JSONObject result;
                    if (!registered) result = register();
                    else result = request("GET", "/v1/camera/control" + query(), null);
                    if (running) { config.apply(result); registered = true; }
                } catch (Exception error) { registered = false; if (running) state = "连接中断，等待 Coo 恢复"; }
                finally { polling.set(false); }
            });
            if (running) worker.postDelayed(this, 5000);
        }
    };
    private final Runnable sample = new Runnable() {
        @Override public void run() {
            if (!running) return;
            try {
                if ((!nativeOnly || NativeCaptureBroker.requested("camera")) && camera != null && cameraSession != null && reader != null) {
                    CaptureRequest.Builder capture = camera.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
                    capture.addTarget(reader.getSurface());
                    capture.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
                    capture.set(CaptureRequest.JPEG_ORIENTATION, jpegOrientation());
                    cameraSession.capture(capture.build(), null, worker);
                }
            } catch (Exception error) { state = "摄像头采样暂不可用"; }
            if (running) worker.postDelayed(this, nativeOnly ? 300L : 2000L);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        DiagnosticLog.get(this).record(DiagnosticLog.Event.CAMERA, DiagnosticLog.Action.START, DiagnosticLog.Result.STARTED);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "摄像头观察", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("由你开启的摄像头观察，随时可停止");
        ((NotificationManager)getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(channel);
        config = new CameraSettings(this); network = Executors.newSingleThreadExecutor();
        thread = new HandlerThread("coo-camera"); thread.start(); worker = new Handler(thread.getLooper());
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) { stopSelf(); return START_NOT_STICKY; }
        if ((SWITCH.equals(intent.getAction()) || CONTROL.equals(intent.getAction())) && !running) { stopSelf(); return START_NOT_STICKY; }
        if (SWITCH.equals(intent.getAction()) && running) { worker.post(this::openCamera); return START_NOT_STICKY; }
        if (CONTROL.equals(intent.getAction()) && running) {
            String patch = intent.getStringExtra(PATCH);
            if (patch != null) network.execute(() -> {
                if (!running) return;
                try {
                    JSONObject body = new JSONObject(patch).put("device_id", deviceId).put("session_id", sessionId);
                    JSONObject result = request("POST", "/v1/camera/control", body);
                    if (running) { config.apply(result); registered = true; }
                } catch (Exception error) { registered = false; if (running) state = "设置将在重新连接后同步"; }
            });
            return START_NOT_STICKY;
        }
        if (!START.equals(intent.getAction()) || running) return START_NOT_STICKY;
        Settings settings = new Settings(this);
        if (settings.endpoint().isEmpty() || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            state = "请先连接 Coo 并允许相机"; stopSelf(); return START_NOT_STICKY;
        }
        connection = settings.connection(); deviceId = settings.deviceId();
        nativeOnly = intent.getBooleanExtra("native_only", settings.worldCapture());
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(125, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA);
            else startForeground(125, notification());
        } catch (RuntimeException error) { state = "系统没有允许启动摄像头"; stopSelf(); return START_NOT_STICKY; }
        running = true; active = true; state = "正在连接 Coo…";
        if (nativeOnly) { state="World 相机会话已开启 · 等待请求"; worker.post(this::openCamera); return START_NOT_STICKY; }
        network.execute(() -> {
            try {
                JSONObject result = register();
                if (!running) return;
                registered = true; config.apply(result);
                worker.post(this::openCamera); worker.postDelayed(poll, 5000);
            } catch (Exception error) {
                if (running) { state = error.getMessage() != null && error.getMessage().contains("HTTP_404") ? "电脑端手机通道需更新，摄像头未开启" : "无法连接摄像头通道，摄像头未开启"; stopSelf(); }
            }
        });
        return START_NOT_STICKY;
    }
    private Notification notification() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, CameraCaptureService.class).setAction(STOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).putExtra("open_camera", true), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_tina).setContentTitle("奶coo · 摄像头观察开启")
                .setContentText("按需分享画面；点此调整或停止").setOngoing(true).setContentIntent(open)
                .setVisibility(Notification.VISIBILITY_PRIVATE).addAction(new Notification.Action.Builder(null, "停止摄像头", stop).build()).build();
    }
    private JSONObject register() throws Exception {
        return request("POST", "/v1/camera/session", config.json().put("device_id", deviceId).put("session_id", sessionId));
    }
    private String query() throws Exception {
        return "?device_id=" + URLEncoder.encode(deviceId, "UTF-8") + "&session_id=" + URLEncoder.encode(sessionId, "UTF-8");
    }
    private JSONObject request(String method, String path, JSONObject body) throws Exception {
        HttpURLConnection req = CooHttp.open(connection, path);
        try {
            req.setRequestMethod(method); req.setConnectTimeout(4000); req.setReadTimeout(7000); req.setInstanceFollowRedirects(false);
            req.setRequestProperty("Authorization", "Bearer " + connection.token());
            if (body != null) {
                req.setRequestProperty("Content-Type", "application/json"); req.setDoOutput(true);
                try (OutputStream out = req.getOutputStream()) { out.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            }
            int status = req.getResponseCode(); if (status / 100 != 2) throw new IllegalStateException("HTTP_" + status);
            if (method.equals("DELETE")) return new JSONObject();
            try (InputStream in = req.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[4096]; int n; while ((n = in.read(chunk)) != -1) out.write(chunk, 0, n);
                return new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
            }
        } finally { req.disconnect(); }
    }
    @SuppressWarnings("deprecation") private int jpegOrientation() {
        int rotation = ((WindowManager)getSystemService(WINDOW_SERVICE)).getDefaultDisplay().getRotation();
        int degrees = rotation == Surface.ROTATION_90 ? 90 : rotation == Surface.ROTATION_180 ? 180 : rotation == Surface.ROTATION_270 ? 270 : 0;
        return (sensorDegrees + (cameraFacing == CameraCharacteristics.LENS_FACING_FRONT ? degrees : -degrees) + 360) % 360;
    }
    @SuppressWarnings("deprecation") private void openCamera() {
        closeCamera();
        if (!running) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) { state = "相机权限已关闭"; stopSelf(); return; }
        final int generation = cameraGeneration;
        try {
            CameraManager manager = (CameraManager)getSystemService(CAMERA_SERVICE);
            int wanted = "back".equals(config.facing()) ? CameraCharacteristics.LENS_FACING_BACK : CameraCharacteristics.LENS_FACING_FRONT;
            String id = null; CameraCharacteristics chars = null;
            for (String candidate : manager.getCameraIdList()) {
                CameraCharacteristics c = manager.getCameraCharacteristics(candidate);
                Integer facing = c.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == wanted && c.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) != null) { id = candidate; chars = c; break; }
            }
            if (id == null || chars == null) throw new IllegalStateException("没有这个摄像头");
            Size[] sizes = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP).getOutputSizes(ImageFormat.JPEG);
            if (sizes == null || sizes.length == 0) throw new IllegalStateException("摄像头不支持照片输出");
            Size selected = null;
            for (Size size : sizes) {
                if (Math.max(size.getWidth(), size.getHeight()) <= 1600 && Math.min(size.getWidth(), size.getHeight()) >= 480
                        && (selected == null || (long)size.getWidth() * size.getHeight() > (long)selected.getWidth() * selected.getHeight())) selected = size;
            }
            if (selected == null) for (Size size : sizes) if (selected == null || (long)size.getWidth() * size.getHeight() < (long)selected.getWidth() * selected.getHeight()) selected = size;
            Integer sensor = chars.get(CameraCharacteristics.SENSOR_ORIENTATION);
            sensorDegrees = sensor == null ? 0 : sensor; cameraFacing = wanted; decodeSample = 1;
            while (Math.max(selected.getWidth(), selected.getHeight()) / decodeSample > 1600) decodeSample *= 2;
            reader = ImageReader.newInstance(selected.getWidth(), selected.getHeight(), ImageFormat.JPEG, 2);
            reader.setOnImageAvailableListener(source -> receiveFrame(source, generation), worker);
            manager.openCamera(id, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice device) {
                    if (!running || generation != cameraGeneration) { device.close(); return; }
                    camera = device;
                    try {
                        device.createCaptureSession(Arrays.asList(reader.getSurface()), new CameraCaptureSession.StateCallback() {
                            @Override public void onConfigured(CameraCaptureSession session) {
                                if (!running || generation != cameraGeneration) { session.close(); return; }
                                cameraSession = session; state = "摄像头已开启，正在更新画面";
                                worker.removeCallbacks(sample); worker.post(sample);
                            }
                            @Override public void onConfigureFailed(CameraCaptureSession session) { if (generation == cameraGeneration) { state = "摄像头配置失败"; stopSelf(); } }
                        }, worker);
                    } catch (Exception error) { state = "摄像头配置失败"; stopSelf(); }
                }
                @Override public void onDisconnected(CameraDevice device) { device.close(); if (generation == cameraGeneration && running) { state = "摄像头已断开"; stopSelf(); } }
                @Override public void onError(CameraDevice device, int error) { device.close(); if (generation == cameraGeneration && running) { state = "摄像头不可用或被其他应用占用"; stopSelf(); } }
            }, worker);
        } catch (Exception error) { state = "无法打开所选摄像头"; stopSelf(); }
    }
    private void closeCamera() {
        cameraGeneration++; worker.removeCallbacks(sample); lastPublishedPixels = null; lastWakePixels = null; lastPublished = 0;
        if (cameraSession != null) { cameraSession.close(); cameraSession = null; }
        if (camera != null) { camera.close(); camera = null; }
        if (reader != null) { reader.close(); reader = null; }
        preview = null;
    }
    private void receiveFrame(ImageReader source, int generation) {
        Image image = null;
        try {
            image = source.acquireLatestImage(); if (image == null || !running || generation != cameraGeneration) return;
            ByteBuffer buffer = image.getPlanes()[0].getBuffer(); byte[] jpeg = new byte[buffer.remaining()]; buffer.get(jpeg);
            BitmapFactory.Options opt = new BitmapFactory.Options(); opt.inSampleSize = decodeSample;
            Bitmap raw = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length, opt); if (raw == null) return;
            Bitmap oriented = raw;
            try {
                int orientation = new ExifInterface(new ByteArrayInputStream(jpeg)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
                Matrix matrix = new Matrix();
                if (orientation == ExifInterface.ORIENTATION_ROTATE_90) matrix.postRotate(90);
                else if (orientation == ExifInterface.ORIENTATION_ROTATE_180) matrix.postRotate(180);
                else if (orientation == ExifInterface.ORIENTATION_ROTATE_270) matrix.postRotate(270);
                if (!matrix.isIdentity()) oriented = Bitmap.createBitmap(raw, 0, 0, raw.getWidth(), raw.getHeight(), matrix, true);
                preview = scale(oriented, 640);
                if (NativeCaptureBroker.requested("camera")) {
                    ByteArrayOutputStream frame = new ByteArrayOutputStream(); preview.compress(Bitmap.CompressFormat.JPEG, 75, frame);
                    NativeCaptureBroker.frame(this, "camera", frame.toByteArray(), Instant.now().toString());
                }
                if (nativeOnly) return;
                Bitmap small = Bitmap.createScaledBitmap(oriented, 32, 32, true); int[] pixels = new int[1024]; small.getPixels(pixels, 0, 32, 0, 0, 32, 32);
                if (small != oriented) small.recycle();
                double difference = difference(pixels, lastPublishedPixels);
                boolean meaningfulChange = !config.adaptive() || difference(pixels, lastWakePixels) >= .008;
                long now = SystemClock.elapsedRealtime();
                long interval = ScreenCadence.intervalMs(config.seconds(), config.adaptive(), difference, false);
                if (registered && (lastPublished == 0 || now - lastPublished >= interval) && uploading.compareAndSet(false, true)) {
                    String q = config.quality();
                    if (config.adaptive() && lastPublishedPixels != null && difference < .008) q = "low";
                    int edge = q.equals("high") ? 1280 : q.equals("low") ? 480 : 768;
                    int quality = q.equals("high") ? 85 : q.equals("low") ? 60 : 75;
                    Bitmap upload = scale(oriented, edge); ByteArrayOutputStream bytes = new ByteArrayOutputStream(); upload.compress(Bitmap.CompressFormat.JPEG, quality, bytes);
                    if (upload != oriented && upload != preview) upload.recycle();
                    byte[] payload = bytes.toByteArray(); String captured = Instant.now().toString();
                    lastPublished = now; lastPublishedPixels = pixels;
                    network.execute(() -> {
                        try {
                            if (!running || !registered) return;
                            JSONObject body = new JSONObject().put("device_id", deviceId).put("session_id", sessionId).put("captured_at", captured)
                                    .put("mime", "image/jpeg").put("changed", meaningfulChange).put("data", Base64.encodeToString(payload, Base64.NO_WRAP));
                            JSONObject result = request("POST", "/v1/camera/frame", body);
                            if (result.optBoolean("proactive_delivered")) worker.post(() -> { if (running && generation == cameraGeneration) lastWakePixels = pixels; });
                            if (running) state = !result.optBoolean("model_accepts_image", false) ? "当前模型暂不支持识图" : result.optBoolean("proactive_delivered") ? "已交给 Coo 主动观察" : result.optBoolean("proactive_pending") ? "上一帧等待 Coo 处理；最新画面仍可按需查看" : "画面已更新，Coo 可按需查看";
                        } catch (Exception error) { registered = false; if (running) state = "画面发送失败，等待重连"; }
                        finally { uploading.set(false); }
                    });
                }
            } finally { if (oriented != raw && oriented != preview) oriented.recycle(); if (raw != preview) raw.recycle(); }
        } catch (Exception error) { if (running) state = "摄像头画面处理失败"; }
        finally { if (image != null) image.close(); }
    }
    private static Bitmap scale(Bitmap input, int edge) {
        double ratio = Math.min(1.0, edge / (double)Math.max(input.getWidth(), input.getHeight()));
        if (ratio == 1.0) return input;
        return Bitmap.createScaledBitmap(input, Math.max(1, (int)Math.round(input.getWidth() * ratio)), Math.max(1, (int)Math.round(input.getHeight() * ratio)), true);
    }
    static double difference(int[] a, int[] b) {
        if (b == null || a.length != b.length) return 1;
        long sum = 0;
        for (int i = 0; i < a.length; i++) for (int shift : new int[]{0, 8, 16}) sum += Math.abs(((a[i] >> shift) & 255) - ((b[i] >> shift) & 255));
        return sum / (a.length * 3.0 * 255.0);
    }
    @Override public void onDestroy() {
        NativeCaptureBroker.stopped("camera");
        DiagnosticLog.get(this).record(DiagnosticLog.Event.CAMERA, DiagnosticLog.Action.STOP, DiagnosticLog.Result.STOPPED);
        running = false; active = false; preview = null;
        if (state.startsWith("摄像头已开启") || state.startsWith("画面已") || state.startsWith("已交给")) state = "已关闭";
        if (worker != null) worker.post(this::closeCamera);
        if (thread != null) thread.quitSafely();
        if (network != null) {
            Settings.Connection old = connection;
            if (old != null && deviceId != null) network.execute(() -> { try { request("DELETE", "/v1/camera/session" + query(), null); } catch (Exception ignored) { } });
            network.shutdown();
        }
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
