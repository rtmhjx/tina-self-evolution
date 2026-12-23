package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Opt-in anonymous usage and fixed-label diagnostic events; never reads conversation data. */
final class TelemetryReporter {
    interface Result { void done(boolean ok, String message); }
    static final int MAX_LOG_BYTES = 256 * 1024;
    private static TelemetryReporter instance;
    static synchronized TelemetryReporter get(Context context) {
        if (instance == null) instance = new TelemetryReporter(context.getApplicationContext());
        return instance;
    }
    private final SharedPreferences prefs;
    private final String version;
    private final String packagedEndpoint;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private TelemetryReporter(Context context) {
        prefs = context.getSharedPreferences("optional_telemetry_v1", Context.MODE_PRIVATE);
        String configured = "";
        try (java.io.InputStream input = context.getAssets().open("telemetry-server.txt")) {
            byte[] bytes = new byte[2048]; int count = input.read(bytes);
            if (count > 0) configured = normalizeEndpoint(new String(bytes, 0, count, StandardCharsets.UTF_8));
        } catch (Exception ignored) { }
        packagedEndpoint = configured;
        String name = "unknown";
        try { name = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName; } catch (Exception ignored) { }
        version = name == null ? "unknown" : name;
    }
    String endpoint() { return prefs.getString("endpoint", packagedEndpoint); }
    boolean usageEnabled() { return prefs.getBoolean("usage", false); }
    boolean failuresEnabled() { return prefs.getBoolean("failures", false); }
    static String normalizeEndpoint(String value) throws Exception {
        URI url = new URI(value.trim());
        String scheme = url.getScheme(), host = url.getHost();
        boolean loopback = "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host) || "::1".equals(host);
        if (host == null || url.getUserInfo() != null || url.getQuery() != null || url.getFragment() != null
                || !("https".equalsIgnoreCase(scheme) || ("http".equalsIgnoreCase(scheme) && loopback))) throw new IllegalArgumentException();
        String path = url.getPath() == null ? "" : url.getPath();
        while (path.endsWith("/")) path = path.substring(0, path.length() - 1);
        return new URI(scheme.toLowerCase(java.util.Locale.ROOT), null, host, url.getPort(), path, null, null).toString();
    }
    void configure(String endpoint, boolean usage, boolean failures) throws Exception {
        String normalized = (usage || failures || !endpoint.trim().isEmpty()) ? normalizeEndpoint(endpoint) : "";
        prefs.edit().putString("endpoint", normalized).putBoolean("usage", usage).putBoolean("failures", failures).commit();
    }
    private synchronized String installationId() {
        String id = prefs.getString("installation_id", "");
        if (id.isEmpty()) { id = UUID.randomUUID().toString(); prefs.edit().putString("installation_id", id).commit(); }
        return id;
    }
    void startup() { if (usageEnabled()) enqueue("startup", null, true, null); }
    void failure(String line) { if (failuresEnabled()) enqueue("diagnostic", line, true, null); }
    void sendPreview(String text, Result callback) {
        if (text.getBytes(StandardCharsets.UTF_8).length > MAX_LOG_BYTES) {
            callback.done(false, "日志超过 256 KiB，未上传；可以继续使用明文分享。"); return;
        }
        if (JSONObject.quote(text).getBytes(StandardCharsets.UTF_8).length + 1024 > 300 * 1024) {
            callback.done(false, "日志编码后超过服务器上限，未上传；可以继续使用明文分享。"); return;
        }
        enqueue("diagnostic", text, false, callback);
    }
    private void enqueue(String kind, String log, boolean automatic, Result callback) {
        final String endpoint = endpoint();
        if (endpoint.isEmpty()) { if (callback != null) callback.done(false, "请先设置反馈服务器地址。"); return; }
        final String installation = installationId();
        worker.execute(() -> {
            if (automatic && (!endpoint.equals(endpoint()) || ("startup".equals(kind) ? !usageEnabled() : !failuresEnabled()))) return;
            boolean ok = false;
            try {
                JSONObject payload = new JSONObject().put("kind", kind).put("installation_id", installation)
                        .put("event_id", UUID.randomUUID().toString()).put("app_version", version)
                        .put("platform", "android").put("occurred_at", Instant.now().toString());
                if ("diagnostic".equals(kind)) payload.put("consent", true).put("log", log);
                byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
                HttpURLConnection connection = (HttpURLConnection) new java.net.URL(endpoint + "/v1/telemetry").openConnection();
                try {
                    connection.setConnectTimeout(6000); connection.setReadTimeout(6000); connection.setInstanceFollowRedirects(false);
                    connection.setRequestMethod("POST"); connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    connection.setFixedLengthStreamingMode(body.length);
                    try (java.io.OutputStream out = connection.getOutputStream()) { out.write(body); }
                    int status = connection.getResponseCode(); ok = status == 200 || status == 201;
                } finally { connection.disconnect(); }
            } catch (Exception ignored) { }
            if (callback != null) { final boolean delivered = ok; main.post(() -> callback.done(delivered, delivered ? "日志已提交。" : "提交未成功，请稍后重试或使用明文分享。")); }
        });
    }
}
