package net.tina.mobile;

import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Sends the original audio bytes to an explicitly configured audio endpoint, never to chat. */
final class AudioRelayUploader implements AutoCloseable {
    private final AudioRelayStore store;
    private final AudioRelaySettings settings;
    private final Runnable onChanged;
    private final Object requestLock = new Object();
    private volatile HttpURLConnection active;
    private volatile boolean closed;
    boolean isUploading() { return active != null; }

    AudioRelayUploader(AudioRelayStore store, AudioRelaySettings settings, Runnable onChanged) {
        this.store = store; this.settings = settings; this.onChanged = onChanged;
    }

    /** Processes at most one due chunk. True means an attempt was made, not an ACK was received. */
    synchronized boolean uploadOne() {
        if (closed) return false;
        String endpoint, token;
        try { synchronized (settings) { endpoint = settings.endpoint(); token = settings.token(); } }
        catch (Exception unavailable) { return false; }
        if (endpoint.isEmpty()) return false;
        AudioRelayStore.Entry entry = store.nextPending(endpoint);
        if (entry == null) return false;
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(endpoint).openConnection();
            synchronized (requestLock) {
                if (closed) { connection.disconnect(); return false; }
                active = connection;
            }
            connection.setRequestMethod("POST"); connection.setConnectTimeout(5000); connection.setReadTimeout(15000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Content-Type", "application/octet-stream");
            connection.setRequestProperty("X-Tina-Audio-Meta", Base64.encodeToString(entry.metadata.toJson().toString().getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP));
            connection.setRequestProperty("X-Tina-Audio-SHA256", entry.sha256);
            connection.setRequestProperty("X-Tina-Audio-Chunk-Id", entry.id);
            connection.setDoOutput(true); connection.setFixedLengthStreamingMode(entry.bytes);
            long sent = 0;
            try (InputStream input = new FileInputStream(entry.file); OutputStream output = connection.getOutputStream()) {
                byte[] bytes = new byte[32 * 1024]; int count;
                while ((count = input.read(bytes)) >= 0) {
                    if (closed) throw new java.io.InterruptedIOException();
                    if (sent + count > entry.bytes) throw new java.io.IOException("local audio changed");
                    output.write(bytes, 0, count); sent += count;
                }
                if (sent != entry.bytes) throw new java.io.IOException("local audio incomplete");
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                store.markFailed(entry.id, "音频服务返回 HTTP " + status + "，原始片段已保留"); return true;
            }
            JSONObject receipt;
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream buffer = new ByteArrayOutputStream()) {
                byte[] bytes = new byte[4096]; int count;
                while ((count = input.read(bytes)) >= 0) {
                    if (closed) throw new java.io.InterruptedIOException();
                    if (buffer.size() + count > 64 * 1024) throw new java.io.IOException("oversized audio receipt");
                    buffer.write(bytes, 0, count);
                }
                receipt = new JSONObject(buffer.toString(StandardCharsets.UTF_8.name()));
            }
            if (!"tina-audio/1".equals(receipt.optString("protocol")) || !Boolean.TRUE.equals(receipt.opt("durable"))
                    || !entry.id.equals(receipt.optString("id")) || !entry.sha256.equals(receipt.optString("sha256"))
                    || (!(receipt.opt("bytes") instanceof Integer) && !(receipt.opt("bytes") instanceof Long))
                    || ((Number) receipt.opt("bytes")).longValue() != entry.bytes) {
                store.markFailed(entry.id, "音频保存回执不匹配，原始片段已保留"); return true;
            }
            synchronized (requestLock) { if (!closed) store.markDelivered(entry.id); }
            return true;
        } catch (Exception unavailable) {
            if (!closed) store.markFailed(entry.id, "音频上传暂时失败，原始片段已保留并等待重试");
            return true;
        } finally {
            synchronized (requestLock) { if (active == connection) active = null; }
            if (connection != null) connection.disconnect();
            if (!closed && onChanged != null) onChanged.run();
        }
    }

    @Override public void close() {
        HttpURLConnection connection;
        synchronized (requestLock) { closed = true; connection = active; }
        if (connection != null) connection.disconnect();
    }
}
