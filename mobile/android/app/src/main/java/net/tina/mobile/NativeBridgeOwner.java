package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.net.HttpURLConnection;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.concurrent.atomic.AtomicBoolean;

/** Default Android process owns device primitives, independently of the optional :engine process. */
final class NativeBridgeOwner {
    private static NativeSurfaceServer server;
    static synchronized NativeSurfaceServer ensure(Context context) throws Exception {
        if (server == null) {
            Settings settings = new Settings(context);
            NativeSurfaceServer candidate = new NativeSurfaceServer(context, settings.nativeBridgeToken(), new NativeCaptureBroker(context));
            candidate.start(); server = candidate;
        }
        return server;
    }
    static synchronized void stopSpeakingIfRunning() {
        NativeSurfaceServer current = server;
        if (current != null) current.stopSpeaking();
    }
    static boolean isBluetoothAudioOutputConnected(Context context) {
        return NativeSurfaceServer.isBluetoothAudioOutputConnected(context);
    }
    static JSONObject enqueueAutoPlayAudio(Context context, String messageId, String localFilePath) throws Exception {
        return ensure(context).enqueueAutoPlayAudio(messageId, localFilePath);
    }
    static JSONObject playManualAudio(Context context, String localFilePath) throws Exception {
        return ensure(context).playManualAudio(localFilePath);
    }

    static JSONObject beginStreamAudio(Context context, String dedupId, int sampleRate, int channels) throws Exception {
        return ensure(context).beginStreamAudio(dedupId, sampleRate, channels);
    }

    static boolean writeStreamAudio(String streamId, byte[] pcm) {
        NativeSurfaceServer current = server;
        if (current == null || streamId == null || streamId.isEmpty() || pcm == null || pcm.length == 0) return false;
        return current.writeStreamAudio(streamId, pcm);
    }

    static JSONObject endStreamAudio(String streamId, boolean completed) throws Exception {
        NativeSurfaceServer current = server;
        if (current == null) {
            return NativeCaptureBroker.json("ok", false, "state", "unavailable", "reason", "native_bridge_not_started");
        }
        return current.endStreamAudio(streamId, completed);
    }
    // Sync clients can overlap briefly when switching bots. Only one may
    // claim a local operation and write its crash marker at a time.
    private static final AtomicBoolean polling = new AtomicBoolean();
    private static NativeEffectJournal journal;

    static void poll(Context context, Settings.Connection connection) throws Exception {
        if (!polling.compareAndSet(false, true)) return;
        try { pollCurrent(context, connection); }
        finally { polling.set(false); }
    }

    private static NativeEffectJournal effects(Context context) {
        if (journal == null) {
            SharedPreferences records = context.getSharedPreferences("native_effects", Context.MODE_PRIVATE);
            journal = new NativeEffectJournal(new NativeEffectJournal.Storage() {
                public String read() { return records.getString("pending", "[]"); }
                public void save(String json) { records.edit().putString("pending", json).apply(); }
            });
        }
        return journal;
    }

    private static boolean isCurrent(Settings settings, Settings.Connection connection, String device) throws Exception {
        Settings.Connection current = settings.connection();
        return device.equals(settings.deviceId()) && connection.endpoint.equals(current.endpoint)
                && connection.token().equals(current.token());
    }

    private static void pollCurrent(Context context, Settings.Connection connection) throws Exception {
        Settings settings = new Settings(context);
        NativeSurfaceServer bridge = ensure(context);
        String device = settings.deviceId();
        if (!isCurrent(settings, connection, device)) return;
        JSONObject request = NativeCaptureBroker.json("device_id", device, "capabilities", bridge.invoke("/native/capabilities", new JSONObject()));
        JSONObject batch = request(connection, "/v1/native/poll", request);
        JSONArray operations = batch.optJSONArray("operations"); if (operations == null) return;
        // Old hosts only understand the original receipt. A new host must
        // advertise both the effect protocol and its durable database identity.
        String serverId = batch.optString("server_id");
        boolean reportsEffects = batch.optBoolean("native_effects") && !serverId.isEmpty();
        String scope = reportsEffects ? MediaStore.digest(new JSONArray().put(connection.endpoint).put(serverId)
                .put(device).put(connection.token()).toString().getBytes(StandardCharsets.UTF_8)) : "";
        NativeEffectJournal outbox = reportsEffects ? effects(context) : null;
        SharedPreferences receipts = context.getSharedPreferences("native_receipts", Context.MODE_PRIVATE);
        for (int i = 0; i < operations.length(); i++) {
            JSONObject op = operations.getJSONObject(i); String id = op.getString("operation_id");
            if (!isCurrent(settings, connection, device)) return;
            if (!device.equals(op.optString("device_id"))) continue;
            // Preserve the original key across upgrades, including the
            // unknown marker written before a potentially irreversible action.
            String key = MediaStore.digest((connection.endpoint + "\n" + id).getBytes(StandardCharsets.UTF_8));
            String prior = receipts.getString(key, ""); JSONObject result;
            if (!prior.isEmpty()) {
                String owner = receipts.getString("owner." + key, "");
                result = owner.isEmpty() || owner.equals(scope) ? new JSONObject(prior)
                        : NativeCaptureBroker.json("ok", false, "state", "unknown", "reason", "receipt_scope_changed");
            } else {
                result = NativeCaptureBroker.json("ok", false, "state", "unknown", "reason", "execution_receipt_pending");
                if (!receipts.edit().putString(key, result.toString()).putString("owner." + key, scope).commit()) {
                    throw new IllegalStateException("native_receipt_not_saved");
                }
                JSONObject args = op.optJSONObject("args"); if (args == null) args = new JSONObject();
                args.put("device_id", device);
                if ("/native/audio".equals(op.optString("path")) && "play_media".equals(args.optString("action"))) {
                    try {
                        prepareRemoteAudioFile(context, connection, device, args);
                    } catch (Exception fetchErr) {
                        result = NativeCaptureBroker.json("ok", false, "state", "unavailable", "reason",
                                fetchErr.getMessage() == null ? "remote_media_fetch_failed" : fetchErr.getMessage());
                    }
                }
                String path = op.getString("path");
                NativeEffectJournal.Playback playback = outbox == null ? null : outbox.observe(scope, id, path, args);
                if ("unknown".equals(result.optString("state"))) {
                    if (!isCurrent(settings, connection, device)) return;
                    result = bridge.invoke(path, args, playback);
                }
                if (!result.has("state")) {
                    boolean snapshot = "/native/capabilities".equals(path) && result.optBoolean("ok");
                    result.put("state", snapshot ? "succeeded" : result.optBoolean("ok") ? "unknown" : "unavailable");
                }
                String st = result.optString("state", "");
                if (!ALLOWED_RESULT_STATES.contains(st)) {
                    result.put("raw_state", st);
                    result.put("state", result.optBoolean("ok") ? "unknown" : "unavailable");
                }
                if (!receipts.edit().putString(key, result.toString()).commit()) throw new IllegalStateException("native_receipt_not_saved");
                if (playback != null) playback.accepted(result);
            }
            JSONObject envelope = NativeCaptureBroker.json("device_id", device, "operation_id", id, "result", result);
            if ("succeeded".equals(result.optString("state")) && result.has("media_id")) {
                JSONObject media=bridge.invoke("/native/media", NativeCaptureBroker.json("device_id", device, "media_id", result.getString("media_id")));
                if("succeeded".equals(media.optString("state"))) envelope.put("media",media);
                else {
                    result=NativeCaptureBroker.json("ok",false,"state","unavailable","reason","captured_media_expired","capture_receipt",result);
                    receipts.edit().putString(key,result.toString()).commit();envelope.put("result",result);
                }
            }
            try {
                if (!isCurrent(settings, connection, device)) return;
                request(connection, "/v1/native/result", envelope);
            } catch (Exception reportErr) {
                if (isNetworkUnreachable(reportErr)) throw reportErr;
            }
        }
        if (outbox != null) {
            outbox.drain(scope, device, envelope -> {
                if (!isCurrent(settings, connection, device)) return null;
                return request(connection, "/v1/native/effect", envelope);
            });
        }
    }

    private static final java.util.Set<String> ALLOWED_RESULT_STATES = new java.util.HashSet<>(java.util.Arrays.asList(
            "succeeded", "needs_permission", "unavailable", "unknown", "queued", "posted", "requested",
            "rejected", "speaking", "ready", "initializing", "playback_error", "not_started"));

    private static boolean isNetworkUnreachable(Throwable err) {
        Throwable cur = err;
        while (cur != null) {
            if (cur instanceof java.net.SocketException || cur instanceof java.net.UnknownHostException
                    || cur instanceof java.net.SocketTimeoutException || cur instanceof java.io.EOFException
                    || cur instanceof javax.net.ssl.SSLException) {
                return true;
            }
            cur = cur.getCause();
        }
        return false;
    }

    private static final int MAX_REMOTE_AUDIO_BYTES = 8 * 1024 * 1024;
    private static final int MAX_QUEUE_CACHE_FILES = 30;
    private static final long MAX_QUEUE_CACHE_AGE_MS = 24L * 60L * 60L * 1000L;

    private static void prepareRemoteAudioFile(Context context, Settings.Connection connection, String deviceId, JSONObject args) throws Exception {
        if (args.has("local_file") && !args.optString("local_file", "").trim().isEmpty()) return;
        String mediaId = args.optString("media_id", "").trim();
        if (mediaId.isEmpty()) return;
        if (!mediaId.matches("[A-Za-z0-9._-]{1,128}")) {
            throw new IllegalArgumentException("invalid_media_id");
        }
        String expectedSha = args.optString("sha256", "").trim().toLowerCase(java.util.Locale.ROOT);
        String mime = args.optString("mime", "").trim().toLowerCase(java.util.Locale.ROOT);

        File cacheDir = new File(context.getCacheDir(), "voice_queue");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) {
            throw new IllegalStateException("voice_queue_dir_failed");
        }
        pruneVoiceQueueCache(cacheDir, System.currentTimeMillis());

        String encId = java.net.URLEncoder.encode(mediaId, java.nio.charset.StandardCharsets.UTF_8.name());
        String encDev = java.net.URLEncoder.encode(deviceId, java.nio.charset.StandardCharsets.UTF_8.name());
        String path = "/v1/media?id=" + encId + "&device_id=" + encDev;
        HttpURLConnection req = CooHttp.open(connection, path);
        byte[] rawBytes;
        String respMime = mime;
        try {
            req.setConnectTimeout(5000);
            req.setReadTimeout(20000);
            req.setInstanceFollowRedirects(false);
            req.setRequestMethod("GET");
            req.setRequestProperty("Authorization", "Bearer " + connection.token());
            int code = req.getResponseCode();
            if (code != 200) {
                throw new IllegalStateException("remote_media_http_" + code);
            }
            String headerCt = req.getHeaderField("Content-Type");
            if (headerCt != null && !headerCt.trim().isEmpty()) {
                respMime = headerCt.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
            }
            try (InputStream in = req.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (out.size() + n > MAX_REMOTE_AUDIO_BYTES) {
                        throw new IllegalArgumentException("remote_media_too_large");
                    }
                    out.write(buf, 0, n);
                }
                rawBytes = out.toByteArray();
            }
        } finally {
            req.disconnect();
        }

        if (rawBytes.length == 0) {
            throw new IllegalArgumentException("remote_media_empty");
        }

        byte[] decoded = decodeAudioPayloadIfNeeded(rawBytes, respMime);
        if (decoded.length == 0 || decoded.length > MAX_REMOTE_AUDIO_BYTES) {
            throw new IllegalArgumentException("decoded_media_invalid_size");
        }
        String actualSha = MediaStore.digest(decoded);
        if (!expectedSha.isEmpty() && !actualSha.equals(expectedSha)) {
            throw new IllegalArgumentException("remote_media_sha256_mismatch");
        }

        String ext = extensionForMime(respMime.isEmpty() ? mime : respMime);
        String safeId = mediaId.replaceAll("[^A-Za-z0-9._-]", "_");
        File target = new File(cacheDir, safeId + ext);
        File tmp = new File(cacheDir, ".tmp_" + safeId + "_" + System.nanoTime() + ext);
        try {
            try (java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp)) {
                fos.write(decoded);
                fos.getFD().sync();
            }
            if (!tmp.renameTo(target)) {
                throw new IllegalStateException("voice_queue_write_failed");
            }
            target.setLastModified(System.currentTimeMillis());
        } finally {
            if (tmp.exists()) tmp.delete();
        }

        args.put("local_file", target.getAbsolutePath());
        args.put("sha256", actualSha);
        if (!(respMime.isEmpty() ? mime : respMime).isEmpty()) {
            args.put("mime", respMime.isEmpty() ? mime : respMime);
        }
    }

    private static byte[] decodeAudioPayloadIfNeeded(byte[] rawBytes, String mime) {
        if ("application/json".equals(mime) || "text/plain".equals(mime)) {
            String text = new String(rawBytes, StandardCharsets.UTF_8).trim();
            try {
                if (text.startsWith("{")) {
                    JSONObject obj = new JSONObject(text);
                    String b64 = obj.optString("base64", obj.optString("data", obj.optString("audio_base64", ""))).trim();
                    if (!b64.isEmpty()) return android.util.Base64.decode(b64, android.util.Base64.DEFAULT);
                }
            } catch (Exception ignored) { }
            String compact = text.replaceAll("\\s+", "");
            if (!compact.isEmpty() && compact.matches("[A-Za-z0-9+/=_-]+")) {
                try {
                    byte[] out = android.util.Base64.decode(compact, android.util.Base64.DEFAULT);
                    if (out != null && out.length > 0) return out;
                } catch (Exception ignored) { }
            }
        }
        return rawBytes;
    }

    private static String extensionForMime(String mime) {
        String m = mime == null ? "" : mime.trim().toLowerCase(java.util.Locale.ROOT);
        if (m.contains("wav")) return ".wav";
        if (m.contains("mpeg") || m.contains("mp3")) return ".mp3";
        if (m.contains("ogg") || m.contains("opus")) return ".ogg";
        return ".m4a";
    }

    private static void pruneVoiceQueueCache(File cacheDir, long nowMs) {
        File[] files = cacheDir.listFiles();
        if (files == null || files.length == 0) return;
        java.util.List<File> items = new java.util.ArrayList<>();
        for (File f : files) {
            if (!f.isFile()) continue;
            if (f.getName().startsWith(".tmp_")) {
                f.delete();
                continue;
            }
            if (nowMs - f.lastModified() > MAX_QUEUE_CACHE_AGE_MS) {
                f.delete();
                continue;
            }
            items.add(f);
        }
        if (items.size() > MAX_QUEUE_CACHE_FILES) {
            items.sort(java.util.Comparator.comparingLong(File::lastModified));
            int removeCount = items.size() - MAX_QUEUE_CACHE_FILES;
            for (int i = 0; i < removeCount; i++) {
                items.get(i).delete();
            }
        }
    }

    private static JSONObject request(Settings.Connection connection, String path, JSONObject body) throws Exception {
        HttpURLConnection req = CooHttp.open(connection, path);
        try {
            req.setConnectTimeout(5000); req.setReadTimeout(15000); req.setInstanceFollowRedirects(false);
            req.setRequestMethod("POST"); req.setRequestProperty("Authorization", "Bearer " + connection.token());
            req.setRequestProperty("Content-Type", "application/json"); req.setDoOutput(true);
            try (OutputStream out = req.getOutputStream()) { out.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            if (req.getResponseCode() != 200) throw new IllegalStateException("native_channel_unavailable");
            try (InputStream in = req.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096]; int count;
                while ((count = in.read(buffer)) >= 0) { if (out.size() + count > 2*1024*1024) throw new IllegalStateException(); out.write(buffer, 0, count); }
                return new JSONObject(out.toString("UTF-8"));
            }
        } finally { req.disconnect(); }
    }
}
