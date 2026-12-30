// Generated from Tina by tools/sync-coo-workbench.mjs.
package net.tina.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.os.Build;
import android.os.Handler;
import android.os.PowerManager;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.FutureTask;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Companion invokes device primitives in-process. Workbench also exposes an authenticated loopback. Starting this
 * bridge does not load a World, show a pet, request a permission or start device capture.
 */
public final class NativeSurfaceServer implements AutoCloseable {
    public static final int PORT = 8880;
    private static final int BODY_LIMIT = 64 * 1024;
    private static final String CHANNEL = "tina_world_notifications";
    private final Context context;
    private final String token;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger notificationIds = new AtomicInteger(4300);
    private final CopyOnWriteArraySet<Socket> connections = new CopyOnWriteArraySet<>();
    private ThreadPoolExecutor workers;
    private ServerSocket server;
    private Thread listener;
    private volatile boolean closed = true;
    private volatile TextToSpeech speech;
    private volatile boolean speechReady;
    private volatile String speechState = "not_started";
    private AudioFocusRequest activeAudioFocus;
    private final Runnable abandonFocusFallback = this::abandonAudioFocus;
    private static final int MAX_DEDUP_IDS = 64;
    private final Deque<MediaQueueItem> mediaQueue = new ArrayDeque<>();
    private final LinkedHashSet<String> recentDedupIds = new LinkedHashSet<>();
    private MediaPlayer activeMediaPlayer;
    private MediaQueueItem activeMediaItem;
    // Only operations received through negotiated native polling have an
    // observer. Manual playback, local HTTP and voice streams stay independent.
    private final NativeEffectJournal.Callbacks playbacks = new NativeEffectJournal.Callbacks();

    private void finishPlayback(String id, String state) {
        playbacks.finish(id, state);
    }

    private String activePlaybackId;
    private float activePlaybackSpeed = 1.0f;
    private boolean activeAllowSpeaker;
    private MediaStreamSession activeStream;
    private static final int STREAM_PCM_MAX_BYTES = 8 * 1024 * 1024;
    private AudioDeviceCallback audioDeviceCallback;
    private BroadcastReceiver becomingNoisyReceiver;
    private Object audioModeChangedListener;
    private boolean audioWatchRegistered;
    private boolean bluetoothConnected;

    private static final class MediaQueueItem {
        final String playbackId;
        final String filePath;
        final float speed;
        final boolean cleanupFile;
        final boolean allowSpeaker;

        MediaQueueItem(String playbackId, String filePath, float speed, boolean cleanupFile, boolean allowSpeaker) {
            this.playbackId = playbackId;
            this.filePath = filePath;
            this.speed = speed;
            this.cleanupFile = cleanupFile;
            this.allowSpeaker = allowSpeaker;
        }
    }

    /** v87 streaming TTS session: raw pcm_s16le written into a MODE_STREAM AudioTrack by the sync worker thread. */
    private static final class MediaStreamSession {
        final String playbackId;
        final String dedupId;
        final int sampleRate;
        final int channels;
        final AudioTrack track;
        final Object writeLock = new Object();
        final PowerManager.WakeLock wakeLock;
        volatile boolean stopRequested;
        volatile String stopReason = "";
        volatile boolean released;
        boolean started;

        MediaStreamSession(String playbackId, String dedupId, int sampleRate, int channels, AudioTrack track, PowerManager.WakeLock wakeLock) {
            this.playbackId = playbackId;
            this.dedupId = dedupId;
            this.sampleRate = sampleRate;
            this.channels = channels;
            this.track = track;
            this.wakeLock = wakeLock;
        }

        void requestStop(String reason) {
            stopRequested = true;
            if (reason != null && !reason.isEmpty()) stopReason = reason;
            try { track.stop(); } catch (RuntimeException ignored) {}
        }

        void finishPlayback() {
            stopRequested = true;
            try { if (started) track.stop(); } catch (RuntimeException ignored) {}
        }

        void releaseTrack() {
            synchronized (writeLock) {
                if (released) return;
                released = true;
                stopRequested = true;
                try { track.stop(); } catch (RuntimeException ignored) {}
                try { track.release(); } catch (RuntimeException ignored) {}
            }
            if (wakeLock != null) {
                try { if (wakeLock.isHeld()) wakeLock.release(); } catch (RuntimeException ignored) {}
            }
        }

        boolean write(byte[] pcm) {
            if (pcm == null || pcm.length == 0) return true;
            synchronized (writeLock) {
                if (stopRequested || released) return false;
                try {
                    if (!started) { track.play(); started = true; }
                    int offset = 0;
                    while (offset < pcm.length) {
                        int written = track.write(pcm, offset, pcm.length - offset, AudioTrack.WRITE_BLOCKING);
                        if (written <= 0) return false;
                        offset += written;
                        if (stopRequested || released) return false;
                    }
                    return true;
                } catch (RuntimeException failure) {
                    stopRequested = true;
                    stopReason = "track_write_failed";
                    return false;
                }
            }
        }
    }

    static boolean isBluetoothAudioOutputConnected(Context context) {
        if (context == null) return false;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return false;
            AudioDeviceInfo[] outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            if (outputs == null) return false;
            for (AudioDeviceInfo info : outputs) {
                if (info != null && VoiceAlertPolicy.isBluetoothAudioDeviceType(info.getType())) {
                    return true;
                }
            }
            return false;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    static int currentAudioMode(Context context) {
        if (context == null) return AudioManager.MODE_NORMAL;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            return am == null ? AudioManager.MODE_NORMAL : am.getMode();
        } catch (RuntimeException unavailable) {
            return AudioManager.MODE_NORMAL;
        }
    }

    static boolean isInCallOrVoice(Context context) {
        return VoiceAlertPolicy.isCallOrVoiceActive(currentAudioMode(context));
    }
    public interface DeviceAdapter {
        JSONObject capabilities();
        JSONObject invoke(String path, JSONObject request) throws Exception;
    }
    private final DeviceAdapter adapter;

    public NativeSurfaceServer(Context context, String token) {
        this(context, token, null);
    }
    public NativeSurfaceServer(Context context, String token, DeviceAdapter adapter) {
        this.context = context.getApplicationContext();
        if (token == null || token.isEmpty()) throw new IllegalArgumentException("Bridge token is required");
        this.token = token;
        this.adapter = adapter;
    }
    public JSONObject invoke(String path, JSONObject request) throws Exception {
        return invoke(path, request, null);
    }

    JSONObject invoke(String path, JSONObject request, NativeEffectJournal.Playback observer) throws Exception {
        if ("/native/capabilities".equals(path)) return capabilities();
        if ("/native/audio".equals(path) && "tts".equals(request.optString("action"))) return onMain(() -> speak(request, observer));
        if ("/native/audio".equals(path) && "play_media".equals(request.optString("action"))) return onMain(() -> playMedia(request, observer));
        if ("/native/audio".equals(path) && "stop".equals(request.optString("action"))) return onMain(this::stopAllAudio);
        if ("/native/audio".equals(path) && "vibrate".equals(request.optString("action"))) return onMain(() -> vibrateOnly(request));
        if (adapter != null && ("/native/capture".equals(path) || "/native/media".equals(path) || "/native/audio".equals(path)))
            return adapter.invoke(path, request);
        if ("/native/tts".equals(path)) return onMain(() -> speak(request, observer));
        if ("/native/notification".equals(path)) return onMain(() -> notifyUser(request));
        if ("/native/panel".equals(path)) return onMain(() -> panel(request));
        return json("ok", false, "state", "unavailable", "error", "native_capability_unavailable");
    }

    public synchronized void start() throws IOException {
        if (!closed) return;
        // Only a separate Workbench engine consumes the HTTP bridge. A phone
        // paired to a remote World needs no local listener or worker pool.
        if (BuildConfig.LOCAL_WORKBENCH) {
            server = new ServerSocket(PORT, 8, InetAddress.getByName("127.0.0.1"));
            workers = new ThreadPoolExecutor(2, 2, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(8),
                    runnable -> { Thread thread = new Thread(runnable, "Tina-Native-Request"); thread.setDaemon(true); return thread; });
            workers.allowCoreThreadTimeOut(true);
            listener = new Thread(this::accept, "Tina-Native-Listener");
            listener.setDaemon(true);
        }
        closed = false;
        if (listener != null) listener.start();
        registerBluetoothDisconnectGuard();
        main.post(() -> {
            if (closed) return;
            speechState = "initializing";
            try {
                speech = new TextToSpeech(context, status -> {
                    if (closed) return;
                    speechReady = status == TextToSpeech.SUCCESS;
                    speechState = speechReady ? "ready" : "unavailable";
                    TextToSpeech current = speech;
                    if (speechReady && current != null) {
                        current.setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build());
                        current.setLanguage(Locale.CHINA);
                        current.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                            @Override public void onStart(String id) { speechState = "speaking"; }
                            @Override public void onDone(String id) { finishPlayback(id, "succeeded"); speechState = "ready"; main.post(() -> abandonAudioFocus()); }
                            @Override public void onError(String id) { finishPlayback(id, "playback_error"); speechState = "playback_error"; main.post(() -> abandonAudioFocus()); }
                            @Override public void onError(String id, int errorCode) { onError(id); }
                            @Override public void onStop(String id, boolean interrupted) { finishPlayback(id, "stopped"); speechState = "ready"; main.post(() -> abandonAudioFocus()); }
                        });
                    }
                });
            } catch (Exception unavailable) { speechReady = false; speechState = "unavailable"; }
        });
    }

    private void accept() {
        while (!closed) {
            Socket socket = null;
            try {
                socket = server.accept(); socket.setSoTimeout(5000); connections.add(socket);
                Socket accepted = socket;
                workers.execute(() -> serve(accepted));
            } catch (Exception stoppedOrBusy) {
                if (socket != null) {
                    connections.remove(socket);
                    try { socket.close(); } catch (IOException ignored) { }
                }
                if (closed) return;
            }
        }
    }

    private void serve(Socket socket) {
        try (Socket connection = socket) {
            InputStream input = connection.getInputStream();
            String line = readLine(input, 4096);
            String[] parts = line.split(" ");
            if (parts.length != 3 || !parts[2].startsWith("HTTP/1.")) { reply(connection, 400, error("invalid_http")); return; }
            Map<String, String> headers = new HashMap<>();
            int headerBytes = line.length();
            while (!(line = readLine(input, 8192)).isEmpty()) {
                headerBytes += line.length();
                if (headerBytes > 16384) { reply(connection, 413, error("headers_too_large")); return; }
                int colon = line.indexOf(':');
                if (colon <= 0) { reply(connection, 400, error("invalid_header")); return; }
                String key = line.substring(0, colon).toLowerCase(Locale.ROOT);
                if (headers.containsKey(key)) { reply(connection, 400, error("duplicate_header")); return; }
                headers.put(key, line.substring(colon + 1).trim());
            }
            String authorization = headers.getOrDefault("authorization", "");
            if (!MessageDigest.isEqual(("Bearer " + token).getBytes(StandardCharsets.UTF_8), authorization.getBytes(StandardCharsets.UTF_8))) {
                reply(connection, 401, error("unauthorized")); return;
            }
            if (headers.containsKey("transfer-encoding")) { reply(connection, 400, error("content_length_required")); return; }
            String method = parts[0], path = parts[1];
            if ("GET".equals(method) && "/native/capabilities".equals(path)) { reply(connection, 200, capabilities()); return; }
            if (!"POST".equals(method)) { reply(connection, 405, error("method_not_allowed")); return; }
            if (!headers.containsKey("content-length")) { reply(connection, 411, error("content_length_required")); return; }
            int length;
            try { length = Integer.parseInt(headers.get("content-length")); }
            catch (NumberFormatException invalid) { reply(connection, 400, error("invalid_length")); return; }
            if (length < 0 || length > BODY_LIMIT) { reply(connection, 413, error("body_too_large")); return; }
            byte[] body = new byte[length]; int offset = 0;
            while (offset < length) { int count = input.read(body, offset, length - offset); if (count < 0) throw new EOFException(); offset += count; }
            JSONObject request;
            try { request = new JSONObject(new String(body, StandardCharsets.UTF_8)); }
            catch (Exception invalid) { reply(connection, 400, error("invalid_json")); return; }
            JSONObject result = invoke(path, request);
            reply(connection, result.optBoolean("ok") ? 200 : "needs_permission".equals(result.optString("state")) ? 409 : 422, result);
        } catch (Exception ignored) { /* No request contents, URLs or credentials are logged. */ }
        finally { connections.remove(socket); }
    }

    private JSONObject capabilities() {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        boolean notifications = notificationPermission() && manager != null && manager.areNotificationsEnabled();
        net.tina.mobile.Settings settings = new net.tina.mobile.Settings(context);
        boolean muted = settings.voiceAlertMuted();
        boolean bluetoothConnected = isBluetoothAudioOutputConnected(context);
        int audioMode = currentAudioMode(context);
        boolean inCall = VoiceAlertPolicy.isCallOrVoiceActive(audioMode);
        return json("ok", true, "protocol", "tina-native/1", "android_api", Build.VERSION.SDK_INT,
                "tts", json("available", speechReady, "ready", speechReady, "state", speechState, "muted", muted,
                        "voice_enabled", VoiceAlertPolicy.isVoiceEnabledForCapabilities(muted),
                        "bluetooth_connected", bluetoothConnected,
                        "allow_speaker", true,
                        "voice", settings.voiceProfile(),
                        "in_call", inCall,
                        "audio_mode", VoiceAlertPolicy.audioModeName(audioMode),
                        "vibrate", hasVibrator(), "play_media", true, "stream_tts", true, "media_queue_size", currentMediaQueueSize()),
                "notification", json("available", manager != null, "permission_granted", notifications),
                "panel", json("available", true, "state", "optional", "background_launch", "android_policy"),
                "overlay", json("available", true, "permission_granted", Settings.canDrawOverlays(context), "visibility_observation", "surface_process"),
                "capture", adapter == null ? false : adapter.capabilities(), "device_control", false);
    }

    void stopSpeaking() {
        main.post(() -> {
            TextToSpeech current = speech;
            if (current != null) {
                try { current.stop(); } catch (Exception ignored) {}
            }
            if (speechReady) speechState = "ready";
            stopMediaQueueLocked();
            abandonAudioFocus();
        });
    }

    private JSONObject stopAllAudio() {
        TextToSpeech current = speech;
        if (current != null) {
            try { current.stop(); } catch (Exception ignored) {}
        }
        if (speechReady) speechState = "ready";
        stopMediaQueueLocked();
        abandonAudioFocus();
        // The platform reports interrupted utterances asynchronously.
        return json("ok", true, "state", "requested", "stop_requested", true, "media_queue_size", 0);
    }

    private synchronized int currentMediaQueueSize() {
        return mediaQueue.size() + (activeMediaPlayer != null ? 1 : 0) + (activeStream != null ? 1 : 0);
    }

    private synchronized void stopMediaQueueLocked() {
        while (!mediaQueue.isEmpty()) {
            MediaQueueItem item = mediaQueue.pollFirst();
            finishPlayback(item.playbackId, "stopped");
            cleanupTempMediaItem(item);
        }
        abortActiveStreamLocked("media_stopped");
        releaseActiveMediaPlayerLocked(null);
    }

    private void abortActiveStreamLocked(String reason) {
        MediaStreamSession session = activeStream;
        if (session == null) return;
        activeStream = null;
        if (session.playbackId.equals(activePlaybackId)) activePlaybackId = null;
        activeAllowSpeaker = false;
        session.requestStop(reason);
        session.releaseTrack();
    }

    private synchronized void releaseActiveMediaPlayerLocked(MediaQueueItem expected) {
        if (expected != null && expected != activeMediaItem) return;
        MediaQueueItem releasing = activeMediaItem;
        if (expected == null && releasing != null) finishPlayback(releasing.playbackId, "stopped");
        MediaPlayer mp = activeMediaPlayer;
        activeMediaPlayer = null;
        activeMediaItem = null;
        activePlaybackId = null;
        activeAllowSpeaker = false;
        if (mp != null) {
            try { mp.setOnCompletionListener(null); } catch (Exception ignored) {}
            try { mp.setOnErrorListener(null); } catch (Exception ignored) {}
            try { mp.stop(); } catch (Exception ignored) {}
            try { mp.release(); } catch (Exception ignored) {}
        }
        cleanupTempMediaItem(releasing);
    }

    private void cleanupTempMediaItem(MediaQueueItem item) {
        if (item == null || !item.cleanupFile || item.filePath == null || item.filePath.isEmpty()) return;
        try {
            java.io.File f = new java.io.File(item.filePath);
            if (f.isFile() && f.getAbsolutePath().startsWith(context.getCacheDir().getAbsolutePath())) {
                f.delete();
            }
        } catch (Exception ignored) {}
    }

    private void registerBluetoothDisconnectGuard() {
        if (audioWatchRegistered) return;
        audioWatchRegistered = true;
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am != null) {
            // Android sends the current inventory on registration. Keep the
            // first snapshot in the initial poll and publish only real edges.
            bluetoothConnected = isBluetoothAudioOutputConnected(context);
            audioDeviceCallback = new AudioDeviceCallback() {
                @Override public void onAudioDevicesAdded(AudioDeviceInfo[] devices) { updateRoute(); }
                @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] devices) { updateRoute(); }
                private void updateRoute() {
                    if (closed) return;
                    boolean connected = isBluetoothAudioOutputConnected(context);
                    if (connected == bluetoothConnected) return;
                    if (connected) {
                        bluetoothConnected = true;
                        syncCapabilitiesSafely();
                    } else {
                        handleBluetoothAudioDisconnected();
                    }
                }
            };
            try { am.registerAudioDeviceCallback(audioDeviceCallback, main); }
            catch (RuntimeException ignored) { audioDeviceCallback = null; }
            if (Build.VERSION.SDK_INT >= 31) {
                try {
                    AudioManager.OnModeChangedListener modeListener = mode -> {
                        if (closed) return;
                        if (VoiceAlertPolicy.isCallOrVoiceActive(mode)) {
                            stopSpeaking();
                        }
                        syncCapabilitiesSafely();
                    };
                    am.addOnModeChangedListener(context.getMainExecutor(), modeListener);
                    audioModeChangedListener = modeListener;
                } catch (RuntimeException ignored) { audioModeChangedListener = null; }
            }
        }
        becomingNoisyReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context c, Intent intent) {
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent == null ? null : intent.getAction())
                        && !isBluetoothAudioOutputConnected(context)) {
                    handleBluetoothAudioDisconnected();
                }
            }
        };
        try {
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(becomingNoisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(becomingNoisyReceiver, filter);
            }
        } catch (RuntimeException ignored) { becomingNoisyReceiver = null; }
    }

    private void unregisterBluetoothDisconnectGuard() {
        if (!audioWatchRegistered) return;
        audioWatchRegistered = false;
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am != null && audioDeviceCallback != null) {
            try { am.unregisterAudioDeviceCallback(audioDeviceCallback); } catch (RuntimeException ignored) {}
        }
        audioDeviceCallback = null;
        if (am != null && audioModeChangedListener != null && Build.VERSION.SDK_INT >= 31) {
            try { am.removeOnModeChangedListener((AudioManager.OnModeChangedListener) audioModeChangedListener); }
            catch (RuntimeException ignored) {}
        }
        audioModeChangedListener = null;
        if (becomingNoisyReceiver != null) {
            try { context.unregisterReceiver(becomingNoisyReceiver); } catch (RuntimeException ignored) {}
        }
        becomingNoisyReceiver = null;
    }

    private void syncCapabilitiesSafely() {
        try {
            MobileRuntime.get(context).syncNativeCapabilitiesNow();
        } catch (RuntimeException ignored) {}
    }

    private void handleBluetoothAudioDisconnected() {
        if (closed) return;
        boolean changed = bluetoothConnected;
        bluetoothConnected = false;
        stopBluetoothOnlyPlayback();
        net.tina.mobile.Settings settings = new net.tina.mobile.Settings(context);
        if (VoiceAlertPolicy.shouldAutoMuteOnBluetoothDisconnect(settings.voiceAlertMuted())) {
            settings.setVoiceAlertMuted(true);
            MobileRuntime.get(context).refreshVoiceAlertState();
        } else if (changed) {
            syncCapabilitiesSafely();
        }
    }

    private void stopBluetoothOnlyPlayback() {
        main.post(() -> {
            boolean shouldStop;
            synchronized (this) {
                shouldStop = activeMediaPlayer != null || activeStream != null || !mediaQueue.isEmpty();
            }
            if (shouldStop) {
                stopMediaQueueLocked();
                abandonAudioFocus();
            }
        });
    }

    private synchronized boolean isDuplicateAndRemember(String dedupId, boolean interrupt, boolean bypassDedup) {
        if (dedupId == null || dedupId.isEmpty()) return false;
        if (!interrupt && !bypassDedup && recentDedupIds.contains(dedupId)) {
            return true;
        }
        recentDedupIds.remove(dedupId);
        recentDedupIds.add(dedupId);
        while (recentDedupIds.size() > MAX_DEDUP_IDS) {
            Iterator<String> it = recentDedupIds.iterator();
            if (it.hasNext()) { it.next(); it.remove(); } else break;
        }
        return false;
    }

    JSONObject enqueueAutoPlayAudio(String messageId, String localFilePath) throws Exception {
        JSONObject req = json(
                "action", "play_media",
                "local_file", localFilePath == null ? "" : localFilePath,
                "dedup_id", messageId == null ? "" : messageId,
                "interrupt", false,
                "allow_speaker", true);
        return onMain(() -> playMedia(req, null));
    }

    JSONObject playManualAudio(String localFilePath) throws Exception {
        JSONObject req = json(
                "action", "play_media",
                "local_file", localFilePath == null ? "" : localFilePath,
                "interrupt", true,
                "allow_speaker", true,
                "bypass_mute", true,
                "bypass_dedup", true);
        return onMain(() -> playMedia(req, null));
    }

    private JSONObject playMedia(JSONObject request, NativeEffectJournal.Playback observer) {
        boolean muted = new net.tina.mobile.Settings(context).voiceAlertMuted();
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        int mode = am == null ? AudioManager.MODE_NORMAL : am.getMode();
        boolean btConnected = isBluetoothAudioOutputConnected(context);
        VoiceAlertPolicy.GateDecision gate = VoiceAlertPolicy.evaluateMediaPlayGate(muted, mode, btConnected, request);
        long[] pattern = VoiceAlertPolicy.parseVibratePattern(request);
        if (!gate.allowSpeak) {
            boolean vibrated = gate.allowVibrate && pattern != null && triggerVibration(pattern);
            return json("ok", false, "state", "rejected", "reason", gate.rejectReason, "vibrated", vibrated, "muted", muted);
        }

        String localFile = request == null ? "" : request.optString("local_file", "").trim();
        boolean cleanupTemp = false;
        if (localFile.isEmpty() && request != null) {
            String b64 = request.optString("audio_base64", "").trim();
            if (!b64.isEmpty()) {
                String mime = request.optString("mime", "audio/mp4").trim();
                try {
                    byte[] decoded = Base64.decode(b64, Base64.DEFAULT);
                    if (decoded == null || decoded.length == 0 || decoded.length > 8 * 1024 * 1024) {
                        return error("invalid_audio_base64");
                    }
                    java.io.File dir = new java.io.File(context.getCacheDir(), "voice_queue");
                    if (!dir.isDirectory() && !dir.mkdirs()) return error("voice_queue_dir_failed");
                    String ext = mime.toLowerCase(Locale.ROOT).contains("wav") ? ".wav"
                            : (mime.toLowerCase(Locale.ROOT).contains("mp3") || mime.toLowerCase(Locale.ROOT).contains("mpeg") ? ".mp3" : ".m4a");
                    java.io.File tmp = new java.io.File(dir, "inline-" + UUID.randomUUID() + ext);
                    try (java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp)) {
                        fos.write(decoded);
                        fos.getFD().sync();
                    }
                    localFile = tmp.getAbsolutePath();
                    cleanupTemp = true;
                } catch (IllegalArgumentException | IOException badB64) {
                    return error("invalid_audio_base64");
                }
            }
        }
        if (localFile.isEmpty()) return error("missing_audio_source");
        java.io.File audioFile = new java.io.File(localFile);
        if (!audioFile.isFile() || audioFile.length() <= 0L) return error("audio_file_not_found");

        boolean vibrated = pattern != null && triggerVibration(pattern);
        float speed = VoiceAlertPolicy.clampPlaybackSpeed(request.optDouble("speed", 1.0), 1.0f);
        boolean interrupt = request.optBoolean("interrupt", false);
        boolean allowSpeaker = request.optBoolean("allow_speaker", false);
        boolean bypassDedup = request.optBoolean("bypass_dedup", false);
        String dedupId = request.optString("dedup_id", request.optString("media_id", "")).trim();
        if (isDuplicateAndRemember(dedupId, interrupt, bypassDedup)) {
            return json("ok", true, "state", "succeeded", "deduplicated", true, "queue_size", currentMediaQueueSize());
        }
        String playbackId = "media-" + UUID.randomUUID();
        MediaQueueItem item = new MediaQueueItem(playbackId, audioFile.getAbsolutePath(), speed, cleanupTemp, allowSpeaker);
        playbacks.watch(playbackId, observer);
        boolean startNow = false;
        int queuedDepth;
        synchronized (this) {
            if (interrupt) {
                stopMediaQueueLocked();
            }
            if (activeMediaPlayer == null && activeStream == null && mediaQueue.isEmpty()) {
                startNow = true;
                queuedDepth = 0;
            } else {
                mediaQueue.addLast(item);
                queuedDepth = mediaQueue.size();
            }
        }

        requestTransientAudioFocus(am);
        if (startNow) {
            boolean started = startQueueItemNow(am, item);
            if (!started) {
                drainNextMediaItem(am);
                return json("ok", false, "state", "playback_error", "error", "media_playback_failed", "playback_id", playbackId, "speed", speed, "vibrated", vibrated, "muted", muted);
            }
            return json("ok", true, "state", "speaking", "queue_size", currentMediaQueueSize(), "playback_id", playbackId, "speed", speed, "vibrated", vibrated, "muted", muted);
        }
        return json("ok", true, "state", "queued", "queue_size", queuedDepth + 1, "playback_id", playbackId, "speed", speed, "vibrated", vibrated, "muted", muted);
    }

    private boolean startQueueItemNow(AudioManager am, MediaQueueItem item) {
        if (item == null) return false;
        if (closed) {
            finishPlayback(item.playbackId, "stopped");
            cleanupTempMediaItem(item);
            return false;
        }
        MediaPlayer mp = new MediaPlayer();
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
            mp.setAudioAttributes(attrs);
            try { mp.setWakeMode(context, PowerManager.PARTIAL_WAKE_LOCK); } catch (RuntimeException ignored) {}
            mp.setDataSource(item.filePath);
            // Record the first framework callback before scheduling release.
            // A later stop or reuse of the player cannot overwrite that fact.
            mp.setOnCompletionListener(player -> {
                finishPlayback(item.playbackId, "succeeded");
                main.post(() -> {
                    releaseActiveMediaPlayerLocked(item);
                    drainNextMediaItem(am);
                });
            });
            mp.setOnErrorListener((player, what, extra) -> {
                finishPlayback(item.playbackId, "playback_error");
                main.post(() -> {
                    releaseActiveMediaPlayerLocked(item);
                    drainNextMediaItem(am);
                });
                return true;
            });
            mp.prepare();
            if (Build.VERSION.SDK_INT >= 23 && Math.abs(item.speed - 1.0f) > 0.001f) {
                mp.setPlaybackParams(mp.getPlaybackParams().setSpeed(item.speed));
            }
            synchronized (this) {
                activeMediaPlayer = mp;
                activeMediaItem = item;
                activePlaybackId = item.playbackId;
                activePlaybackSpeed = item.speed;
                activeAllowSpeaker = item.allowSpeaker;
            }
            mp.start();
            return true;
        } catch (Exception failure) {
            try { mp.release(); } catch (Exception ignored) {}
            synchronized (this) {
                if (activeMediaPlayer == mp) {
                    activeMediaPlayer = null;
                    activeMediaItem = null;
                    activePlaybackId = null;
                }
            }
            finishPlayback(item.playbackId, "playback_error");
            cleanupTempMediaItem(item);
            return false;
        }
    }

    private void drainNextMediaItem(AudioManager am) {
        MediaQueueItem nextItem = null;
        synchronized (this) {
            if (activeMediaPlayer == null && activeStream == null && !mediaQueue.isEmpty()) {
                nextItem = mediaQueue.pollFirst();
            }
        }
        if (nextItem != null) {
            requestTransientAudioFocus(am);
            if (!startQueueItemNow(am, nextItem)) {
                drainNextMediaItem(am);
            }
            return;
        }
        if (activeMediaPlayer == null && activeStream == null && mediaQueue.isEmpty() && !"speaking".equals(speechState)) {
            abandonAudioFocus();
        }
    }

    JSONObject beginStreamAudio(String dedupId, int sampleRate, int channels) throws Exception {
        return onMain(() -> startStreamAudio(dedupId, sampleRate, channels));
    }

    private JSONObject startStreamAudio(String dedupId, int sampleRate, int channels) {
        boolean muted = new net.tina.mobile.Settings(context).voiceAlertMuted();
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        int mode = am == null ? AudioManager.MODE_NORMAL : am.getMode();
        boolean btConnected = isBluetoothAudioOutputConnected(context);
        VoiceAlertPolicy.GateDecision gate = VoiceAlertPolicy.evaluateMediaPlayGate(muted, mode, btConnected, json("allow_speaker", true));
        if (!gate.allowSpeak) {
            return json("ok", false, "state", "rejected", "reason", gate.rejectReason, "muted", muted);
        }
        boolean busy;
        synchronized (this) { busy = activeMediaPlayer != null || activeStream != null; }
        if (busy) return json("ok", false, "state", "busy", "reason", "media_busy");
        String dedup = dedupId == null ? "" : dedupId.trim();
        if (isDuplicateAndRemember(dedup, false, false)) {
            return json("ok", true, "state", "succeeded", "deduplicated", true, "stream_id", "");
        }
        int rate = sampleRate >= 8000 && sampleRate <= 96000 ? sampleRate : VoiceStreamClient.DEFAULT_SAMPLE_RATE;
        int ch = channels == 1 || channels == 2 ? channels : VoiceStreamClient.DEFAULT_CHANNELS;
        int channelMask = ch == 2 ? AudioFormat.CHANNEL_OUT_STEREO : AudioFormat.CHANNEL_OUT_MONO;
        int minBuffer = AudioTrack.getMinBufferSize(rate, channelMask, AudioFormat.ENCODING_PCM_16BIT);
        if (minBuffer <= 0) minBuffer = rate * ch * 2 / 5;
        int bufferBytes = Math.max(minBuffer, rate * ch * 2 / 5);
        AudioTrack track = null;
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
            AudioFormat format = new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(rate)
                    .setChannelMask(channelMask)
                    .build();
            track = new AudioTrack.Builder()
                    .setAudioAttributes(attrs)
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(bufferBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
            if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                try { track.release(); } catch (RuntimeException ignored) {}
                return json("ok", false, "state", "unavailable", "reason", "audio_track_unavailable");
            }
            PowerManager.WakeLock wakeLock = null;
            try {
                PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Tina:TtsStream");
                    wakeLock.setReferenceCounted(false);
                    wakeLock.acquire(180_000L);
                }
            } catch (RuntimeException ignored) { wakeLock = null; }
            String playbackId = "stream-" + UUID.randomUUID();
            MediaStreamSession session = new MediaStreamSession(playbackId, dedup, rate, ch, track, wakeLock);
            synchronized (this) {
                activeStream = session;
                activePlaybackId = playbackId;
                activePlaybackSpeed = 1.0f;
                activeAllowSpeaker = true;
            }
            requestTransientAudioFocus(am);
            return json("ok", true, "state", "speaking", "stream_id", playbackId, "sample_rate", rate,
                    "channels", ch, "buffer_bytes", bufferBytes, "queue_size", currentMediaQueueSize(), "muted", muted);
        } catch (RuntimeException failure) {
            if (track != null) { try { track.release(); } catch (RuntimeException ignored) {} }
            return json("ok", false, "state", "playback_error", "error", "stream_track_failed");
        }
    }

    boolean writeStreamAudio(String streamId, byte[] pcm) {
        if (pcm == null || pcm.length == 0) return true;
        MediaStreamSession session;
        synchronized (this) { session = activeStream; }
        if (session == null || streamId == null || !session.playbackId.equals(streamId)) return false;
        return session.write(pcm);
    }

    JSONObject endStreamAudio(String streamId, boolean completed) throws Exception {
        return onMain(() -> finishStreamAudio(streamId, completed));
    }

    private JSONObject finishStreamAudio(String streamId, boolean completed) {
        MediaStreamSession session;
        boolean active = false;
        synchronized (this) {
            session = activeStream;
            if (session != null && (streamId == null || streamId.equals(session.playbackId))) {
                activeStream = null;
                if (session.playbackId.equals(activePlaybackId)) activePlaybackId = null;
                activeAllowSpeaker = false;
                active = true;
            }
        }
        if (session == null || (streamId != null && !streamId.equals(session.playbackId))) {
            return json("ok", false, "state", "unknown", "reason", "stream_not_found");
        }
        if (active && completed) {
            session.finishPlayback();
            // 让 AudioTrack 把已写入的尾音（约 200ms 缓冲）播完再 release，不阻塞主线程。
            main.postDelayed(session::releaseTrack, 320L);
        } else {
            if (active) session.requestStop("caller_aborted");
            session.releaseTrack();
        }
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        drainNextMediaItem(am);
        if (activeMediaPlayer == null && activeStream == null && mediaQueue.isEmpty() && !"speaking".equals(speechState)) {
            abandonAudioFocus();
        }
        return json("ok", true, "state", completed ? "succeeded" : "stopped", "stream_id", streamId == null ? "" : streamId);
    }

    private JSONObject vibrateOnly(JSONObject request) {
        boolean muted = new net.tina.mobile.Settings(context).voiceAlertMuted();
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        int mode = am == null ? AudioManager.MODE_NORMAL : am.getMode();
        VoiceAlertPolicy.GateDecision gate = VoiceAlertPolicy.evaluateVibrateOnlyGate(muted, mode, request);
        if (!gate.allowVibrate) {
            return json("ok", false, "state", "rejected", "reason", gate.rejectReason, "vibrated", false, "muted", muted);
        }
        long[] pattern = VoiceAlertPolicy.parseVibratePattern(request);
        if (pattern == null) pattern = new long[]{0L, 220L, 90L, 260L};
        boolean vibrated = triggerVibration(pattern);
        return json("ok", vibrated, "state", vibrated ? "succeeded" : "unavailable", "vibrated", vibrated, "muted", muted);
    }

    private JSONObject speak(JSONObject request, NativeEffectJournal.Playback observer) {
        String text = request.optString("text", "").trim();
        if (text.isEmpty() || text.length() > 4000) return error("text_must_be_1_to_4000_chars");
        boolean muted = new net.tina.mobile.Settings(context).voiceAlertMuted();
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        int mode = am == null ? AudioManager.MODE_NORMAL : am.getMode();
        VoiceAlertPolicy.GateDecision gate = VoiceAlertPolicy.evaluateSpeakGate(muted, mode, request);
        long[] pattern = VoiceAlertPolicy.parseVibratePattern(request);
        if (!gate.allowSpeak) {
            boolean vibrated = gate.allowVibrate && pattern != null && triggerVibration(pattern);
            return json("ok", false, "state", "rejected", "reason", gate.rejectReason, "vibrated", vibrated, "muted", muted);
        }
        TextToSpeech current = speech;
        if (!speechReady || current == null) return json("ok", false, "state", speechState, "error", "tts_not_ready", "vibrated", false, "muted", muted);
        boolean vibrated = pattern != null && triggerVibration(pattern);
        if (request.has("speech_rate")) {
            current.setSpeechRate(VoiceAlertPolicy.clampRateOrPitch(request.optDouble("speech_rate", 1.05), 1.05f));
        }
        if (request.has("pitch")) {
            current.setPitch(VoiceAlertPolicy.clampRateOrPitch(request.optDouble("pitch", 1.0), 1.0f));
        }
        String lang = request.optString("lang", "").trim();
        if (!lang.isEmpty()) {
            try { current.setLanguage(Locale.forLanguageTag(lang)); } catch (Exception ignored) {}
        }
        requestTransientAudioFocus(am);
        String id = "world-" + UUID.randomUUID();
        playbacks.watch(id, observer);
        int result;
        try {
            result = current.speak(text, request.optBoolean("interrupt") ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, id);
        } catch (RuntimeException failed) {
            playbacks.forget(id);
            abandonAudioFocus();
            throw failed;
        }
        if (result == TextToSpeech.ERROR) {
            playbacks.forget(id);
            abandonAudioFocus();
            return json("ok", false, "state", "rejected", "error", "tts_rejected", "vibrated", vibrated, "muted", muted);
        }
        speechState = "queued";
        return json("ok", true, "state", "queued", "utterance_id", id, "vibrated", vibrated, "muted", muted);
    }

    private void requestTransientAudioFocus(AudioManager am) {
        if (am == null) return;
        abandonAudioFocus();
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
        AudioFocusRequest focusReq = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(false)
                .setOnAudioFocusChangeListener(change -> {
                    if (closed) return;
                    if (VoiceAlertPolicy.shouldStopAudioOnFocusChange(change, currentAudioMode(context))) {
                        stopSpeaking();
                        syncCapabilitiesSafely();
                    }
                })
                .build();
        try {
            am.requestAudioFocus(focusReq);
            activeAudioFocus = focusReq;
            main.removeCallbacks(abandonFocusFallback);
            main.postDelayed(abandonFocusFallback, 30_000L);
        } catch (Exception ignored) {}
    }

    private void abandonAudioFocus() {
        main.removeCallbacks(abandonFocusFallback);
        AudioFocusRequest focusReq = activeAudioFocus;
        activeAudioFocus = null;
        if (focusReq == null) return;
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am != null) {
            try { am.abandonAudioFocusRequest(focusReq); } catch (Exception ignored) {}
        }
    }

    private Vibrator resolveVibrator() {
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return vm == null ? null : vm.getDefaultVibrator();
        }
        @SuppressWarnings("deprecation")
        Vibrator v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
        return v;
    }

    private boolean hasVibrator() {
        try {
            Vibrator v = resolveVibrator();
            return v != null && v.hasVibrator();
        } catch (Exception ignored) { return false; }
    }

    private boolean triggerVibration(long[] pattern) {
        if (pattern == null || pattern.length == 0) return false;
        try {
            Vibrator v = resolveVibrator();
            if (v == null || !v.hasVibrator()) return false;
            VibrationEffect effect = VibrationEffect.createWaveform(pattern, -1);
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            @SuppressWarnings("deprecation")
            boolean done = false;
            v.vibrate(effect, attrs);
            done = true;
            return done;
        } catch (Exception ignored) { return false; }
    }

    private JSONObject notifyUser(JSONObject request) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!notificationPermission() || manager == null || !manager.areNotificationsEnabled())
            return json("ok", false, "state", "needs_permission", "permission", "notifications");
        String title = request.optString("title", "Tina"), text = request.optString("text", "");
        if (title.length() > 120 || text.isEmpty() || text.length() > 4000) return error("invalid_notification_text");
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "World 提醒", NotificationManager.IMPORTANCE_DEFAULT));
        int id = notificationIds.incrementAndGet();
        PendingIntent open = PendingIntent.getActivity(context, id, context.getPackageManager().getLaunchIntentForPackage(context.getPackageName()),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_milkcoo)
                .setContentTitle(title).setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(open).setAutoCancel(true).build();
        manager.notify(id, notification);
        return json("ok", true, "state", "posted", "notification_id", id);
    }

    private JSONObject panel(JSONObject request) {
        String url = request.optString("url", ""), title = request.optString("title", "World 面板");
        if (!WorldPanelActivity.allowedUrl(url) || title.length() > 120) return error("invalid_panel_request");
        boolean overlay = request.optBoolean("overlay");
        if (overlay && !Settings.canDrawOverlays(context))
            return json("ok", false, "state", "needs_permission", "permission", "android.permission.SYSTEM_ALERT_WINDOW");
        Intent intent = new Intent(context, overlay ? WorldOverlayService.class : WorldPanelActivity.class)
                .putExtra("url", url).putExtra("title", title);
        if (WorldPanelActivity.runtimeUrl(url)) intent.putExtra("bridge_token", token);
        if (overlay) context.startForegroundService(intent);
        else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        // Activity/background launch or WebView rendering may still be constrained by Android.
        return json("ok", true, "state", "requested", "surface", overlay ? "overlay" : "activity");
    }

    private boolean notificationPermission() {
        return Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private JSONObject onMain(java.util.concurrent.Callable<JSONObject> action) throws Exception {
        FutureTask<JSONObject> task = new FutureTask<>(() -> closed ? error("bridge_closed") : action.call());
        main.post(task);
        try { return task.get(4, TimeUnit.SECONDS); }
        catch (Exception failure) { task.cancel(false); throw failure; }
    }

    private static String readLine(InputStream input, int limit) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int value; (value = input.read()) >= 0;) {
            if (value == '\n') return line.toString(StandardCharsets.ISO_8859_1.name()).replaceFirst("\\r$", "");
            if (line.size() >= limit) throw new IOException("line_too_long");
            line.write(value);
        }
        throw new EOFException();
    }

    private static void reply(Socket connection, int status, JSONObject body) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + status + " Response\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                + bytes.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        OutputStream output = connection.getOutputStream(); output.write(head.getBytes(StandardCharsets.ISO_8859_1)); output.write(bytes); output.flush();
    }

    private static JSONObject error(String message) { return json("ok", false, "state", "rejected", "error", message); }
    private static JSONObject json(Object... pairs) {
        JSONObject value = new JSONObject();
        try { for (int i = 0; i < pairs.length; i += 2) value.put(String.valueOf(pairs[i]), pairs[i + 1]); }
        catch (Exception impossible) { throw new AssertionError(impossible); }
        return value;
    }

    @Override public synchronized void close() {
        closed = true;
        if (server != null) try { server.close(); } catch (IOException ignored) { }
        server = null;
        listener = null;
        for (Socket connection : connections) try { connection.close(); } catch (IOException ignored) { }
        connections.clear();
        if (workers != null) workers.shutdownNow();
        unregisterBluetoothDisconnectGuard();
        main.post(() -> {
            stopMediaQueueLocked();
            abandonAudioFocus();
            TextToSpeech current = speech; speech = null; speechReady = false; speechState = "not_started";
            if (current != null) {
                try { current.stop(); } catch (RuntimeException ignored) { }
                try { current.shutdown(); } catch (RuntimeException ignored) { }
            }
            // Shutdown cannot tell whether a vendor engine stopped or completed
            // a previously queued utterance. Preserve the last observed state.
            playbacks.clear();
        });
    }
}
