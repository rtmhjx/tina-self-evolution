package net.tina.mobile;

import android.net.Uri;
import android.os.SystemClock;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import org.json.JSONObject;

/** Adapter from the app's existing chat outbox/feed to the keyed public relay. */
final class PublicRelayClient {
    private static final Object ENROLLMENT_LOCK = new Object();
    private static final int MAX_RESPONSE = 17 * 1024 * 1024;
    static final int WORLD_STICKER_LIMIT = 512 * 1024;
    private final Settings settings;
    private final Settings.Connection profile;
    private final Set<HttpURLConnection> active = new HashSet<>();
    private volatile boolean stopped;
    private volatile String token = "";
    private volatile String connector = "";
    // The feed is called by the single sync executor. Reuse its receipt on short timeouts.
    private String feedRequest = "";
    private long feedCursor = -1;
    private int feedLimit = -1;

    PublicRelayClient(Settings settings, Settings.Connection profile) {
        this.settings = settings;
        this.profile = profile;
    }

    void close() {
        HttpURLConnection[] calls;
        synchronized (active) {
            stopped = true;
            calls = active.toArray(new HttpURLConnection[0]);
        }
        for (HttpURLConnection call : calls) call.disconnect();
    }

    private String deviceToken() throws Exception { return deviceToken(false); }

    private String deviceToken(boolean roomOnly) throws Exception {
        synchronized (ENROLLMENT_LOCK) {
            checkRunning();
            // A different client in this app may have stored a refreshed
            // device credential. Check the captured endpoint scope before
            // reusing any instance state, so old work cannot change accounts.
            String bound = settings.boundPublicRelay(profile, roomOnly);
            if (bound != null) return token = bound;
            JSONObject reply = post("/relay/enroll", "", new JSONObject().put("key", profile.credential())
                    .put("role", "phone").put("device_id", settings.deviceId()));
            if (!"phone".equals(reply.getString("role")) || !settings.deviceId().equals(reply.getString("device_id")))
                throw new IOException("Unexpected phone enrollment response");
            return token = settings.bindPublicRelay(profile, reply.getString("token"), roomOnly);
        }
    }

    JSONObject worldChat(String operation, JSONObject input) throws Exception {
        String auth = deviceToken(true);
        if (!settings.isCurrentWorldChatRelay(profile)) throw new InterruptedException();
        switch (operation) {
            case "feed": case "post": case "mute": case "notice": case "bot-listen":
            case "sticker-upload": case "sticker-read":
                return post("/relay/world-chat/" + operation, auth, input);
            default: throw new IllegalArgumentException("Unknown world chat operation");
        }
    }

    JSONObject postWorldChat(JSONObject input, File sticker) throws Exception {
        if (sticker != null) {
            if (!sticker.isFile()) throw new IOException("STICKER_FILE_MISSING");
            if (sticker.length() > WORLD_STICKER_LIMIT) throw new IOException("STICKER_TOO_LARGE");
            byte[] bytes;
            try (FileInputStream stream = new FileInputStream(sticker); ByteArrayOutputStream buffer = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[8192];
                int count;
                while ((count = stream.read(chunk)) != -1) {
                    if (buffer.size() + count > WORLD_STICKER_LIMIT) throw new IOException("STICKER_TOO_LARGE");
                    buffer.write(chunk, 0, count);
                }
                bytes = buffer.toByteArray();
            }
            JSONObject uploaded = worldChat("sticker-upload", new JSONObject().put("mime", CooStickers.mime(sticker))
                    .put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))).getJSONObject("sticker");
            String id = uploaded.getString("id");
            if (!id.equals("s_" + MediaStore.digest(bytes))) throw new IOException("STICKER_INVALID_RECEIPT");
            input.put("sticker_id", id);
        }
        return worldChat("post", input);
    }

    WorldSticker readWorldSticker(String id) throws Exception {
        JSONObject reply = worldChat("sticker-read", new JSONObject().put("id", id));
        String data = reply.getString("data");
        if (data.length() > (WORLD_STICKER_LIMIT + 2) / 3 * 4 || !id.equals(reply.getString("id")))
            throw new IOException("STICKER_INVALID_RECEIPT");
        byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
        if (bytes.length == 0 || bytes.length > WORLD_STICKER_LIMIT || !id.equals("s_" + MediaStore.digest(bytes)))
            throw new IOException("STICKER_INVALID_RECEIPT");
        return new WorldSticker(reply.getString("mime"), bytes);
    }

    static final class WorldSticker {
        final String mime;
        final byte[] bytes;
        WorldSticker(String mime, byte[] bytes) { this.mime = mime; this.bytes = bytes; }
    }

    void refreshPeer() throws Exception {
        JSONObject peers = post("/relay/peers", deviceToken(), new JSONObject());
        String found = peers.isNull("connector_id") ? "" : peers.getString("connector_id");
        if (found.isEmpty()) throw new Waiting("公网中转等待电脑绑定");
        if (!found.matches("[A-Za-z0-9_-]{1,128}")) throw new IOException("Invalid relay peer");
        if (!settings.pinPublicRelayConnector(profile, found)) throw new Waiting("电脑绑定已变更 · 原待发记录保留");
        connector = found;
    }

    /** Establish the same paired connector used by chat before service calls. */
    void discover() throws Exception { refreshPeer(); }

    /** The relay binds the supplied transfer to its authenticated phone device. */
    JSONObject bottleTransfer(JSONObject payload) throws Exception {
        return execute(UUID.randomUUID().toString(), "bottle.transfer", payload);
    }

    JSONObject request(String method, String path, JSONObject input) throws Exception {
        if ("GET".equals(method) && path.startsWith("/v1/pet/resource?")) {
            Uri uri = Uri.parse(path);
            JSONObject payload = new JSONObject().put("path", uri.getQueryParameter("path"));
            if ("chunks".equals(uri.getQueryParameter("transfer"))) {
                payload.put("transfer", "chunks").put("offset", Long.parseLong(uri.getQueryParameter("offset")))
                        .put("revision", uri.getQueryParameter("revision"));
            }
            return execute(UUID.randomUUID().toString(), "pet.resource", payload);
        }
        if ("POST".equals(method) && "/v1/screen".equals(path)) {
            JSONObject payload = new JSONObject(input.toString());
            payload.remove("device_id"); payload.remove("mime");
            return execute(UUID.randomUUID().toString(), "screen.frame", payload);
        }
        if ("DELETE".equals(method) && path.startsWith("/v1/screen?")) {
            return execute(UUID.randomUUID().toString(), "screen.stop",
                    new JSONObject().put("session_id", Uri.parse(path).getQueryParameter("session_id")));
        }
        if ("GET".equals(method) && "/v1/ecosystem".equals(path)) {
            return execute(UUID.randomUUID().toString(), "ecosystem.read", new JSONObject());
        }
        if ("POST".equals(method) && "/v1/ecosystem/handoff".equals(path)) {
            String operation = input.getString("operationId");
            if (!operation.matches("[A-Za-z0-9_-]{1,128}")) throw new IOException("Invalid handoff operation");
            JSONObject payload = new JSONObject(input.toString()).put("deviceId", settings.deviceId());
            String requestId = "ecosystem-handoff-" + MediaStore.digest(operation.getBytes(StandardCharsets.UTF_8));
            return execute(requestId, "ecosystem.handoff", payload);
        }
        if ("POST".equals(method) && "/v1/ecosystem/invoke".equals(path)) {
            return execute(UUID.randomUUID().toString(), "ecosystem.invoke", input);
        }
        if ("GET".equals(method) && "/v1/health".equals(path)) {
            JSONObject feed = readFeed(0, 1);
            return new JSONObject().put("ok", true).put("protocol", "tina-mobile/1").put("server_id", feed.getString("server_id"));
        }
        if ("GET".equals(method) && path.startsWith("/v1/feed?")) {
            Uri params = Uri.parse(path);
            return readFeed(Long.parseLong(params.getQueryParameter("after")), Integer.parseInt(params.getQueryParameter("limit")));
        }
        if ("POST".equals(method) && ("/v1/messages".equals(path) || "/v1/media".equals(path))) {
            boolean media = "/v1/media".equals(path);
            String id = input.getString("id");
            JSONObject payload = new JSONObject().put("message_id", id).put("text", input.getString("text"))
                    .put("created_at", input.getString("created_at"));
            if (media) {
                payload.put("mime", input.getString("mime")).put("data", input.getString("data"));
                if (input.has("file_name")) payload.put("file_name", input.getString("file_name"));
            }
            return execute("send-" + id, media ? "media.upload" : "text.send", payload);
        }
        if ("GET".equals(method) && path.startsWith("/v1/media?")) {
            return execute(UUID.randomUUID().toString(), "media.read",
                    new JSONObject().put("media_id", Uri.parse(path).getQueryParameter("id")));
        }
        throw new IOException("当前功能仅支持直连 World");
    }

    private JSONObject readFeed(long after, int limit) throws Exception {
        if (feedRequest.isEmpty() || feedCursor != after || feedLimit != limit) {
            feedRequest = UUID.randomUUID().toString();
            feedCursor = after;
            feedLimit = limit;
        }
        try {
            JSONObject result = execute(feedRequest, "feed.read", new JSONObject().put("after", after).put("limit", limit));
            feedRequest = "";
            return result;
        } catch (ResultUnknown | Failure terminal) {
            feedRequest = "";
            throw terminal;
        }
    }

    private JSONObject execute(String requestId, String operation, JSONObject payload) throws Exception {
        String target = connector;
        if (target.isEmpty()) throw new Waiting("公网中转等待电脑绑定");
        String auth = deviceToken();
        boolean asset = "pet.resource".equals(operation);
        boolean bottle = "bottle.transfer".equals(operation);
        boolean refreshedAssetAuth = false;
        long deadline = SystemClock.elapsedRealtime() + (bottle ? 120_000 : asset ? 30_000 : 6500);
        JSONObject body = new JSONObject().put("request_id", requestId)
                .put("connector_id", target).put("operation", operation).put("payload", payload);
        JSONObject submit;
        while (true) {
            checkRunning();
            if (asset && SystemClock.elapsedRealtime() >= deadline) throw new Waiting("公网中转桌宠资源等待超时");
            try {
                submit = post("/relay/submit", auth, body);
                break;
            } catch (Failure failure) {
                if (asset && !refreshedAssetAuth && (failure.status == 401 || failure.status == 403)) {
                    String current = deviceToken();
                    if (!current.equals(auth)) { auth = current; refreshedAssetAuth = true; continue; }
                }
                // A concurrency rejection happens before reservation. Only
                // this read-only operation can wait for a slot, under one
                // deadline and one ID. Rate/byte limits and uncertain results
                // are not retried, nor are any mutating operations.
                if (!asset || failure.status != 429 || !"concurrency_limit".equals(failure.code)) throw failure;
                if (SystemClock.elapsedRealtime() >= deadline) throw new Waiting("公网中转桌宠资源等待超时");
                Thread.sleep(350);
            }
        }
        if (!requestId.equals(submit.getString("request_id"))) throw new IOException("Unexpected relay receipt");
        // Assets may wait behind the paired computer's other requests. Keep
        // polling this receipt; never submit a replacement job on a timeout.
        // Mutating operations retain the existing short uncertainty window.
        if (!asset && !bottle) deadline = SystemClock.elapsedRealtime() + 6500;
        do {
            checkRunning();
            if (asset && SystemClock.elapsedRealtime() >= deadline) throw new Waiting("公网中转桌宠资源等待超时");
            JSONObject result;
            JSONObject resultBody = new JSONObject().put("request_id", requestId);
            try {
                result = post("/relay/result", auth, resultBody);
            } catch (Failure failure) {
                // This retries only the read-only receipt lookup. A submitted
                // operation is never sent again after authentication changes.
                if (!asset || refreshedAssetAuth || (failure.status != 401 && failure.status != 403)) throw failure;
                String current = deviceToken();
                if (current.equals(auth)) throw failure;
                auth = current; refreshedAssetAuth = true;
                result = post("/relay/result", auth, resultBody);
            }
            // The current server scopes this result to the submitted ID without echoing it.
            if (result.has("request_id") && !requestId.equals(result.getString("request_id"))) throw new IOException("Unexpected relay result");
            String state = result.getString("state");
            if ("unknown".equals(state) || "completed_unavailable".equals(state)) throw new ResultUnknown();
            if ("completed".equals(state) || "rejected".equals(state) || "cancelled".equals(state) || "failed".equals(state)) {
                int status = result.optInt("status", 0);
                String base64 = result.optString("body_base64", "");
                String raw = base64.isEmpty() || "null".equals(base64) ? "{}" :
                        new String(Base64.decode(base64, Base64.DEFAULT), StandardCharsets.UTF_8);
                if (status < 200 || status >= 300 || !"completed".equals(state))
                    throw new Failure(status == 0 ? 503 : status, errorCode(raw), 2);
                return new JSONObject(raw);
            }
            if (!"queued".equals(state) && !"delivered".equals(state) && !"reserved".equals(state))
                throw new IOException("Unexpected relay state");
            Thread.sleep(550);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new Waiting("公网中转等待电脑响应");
    }

    private JSONObject post(String path, String auth, JSONObject body) throws Exception {
        checkRunning();
        HttpURLConnection connection = CooHttp.openBase(Settings.PUBLIC_RELAY_ORIGIN, 0, path);
        synchronized (active) {
            if (stopped) { connection.disconnect(); throw new InterruptedException(); }
            active.add(connection);
        }
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(8000);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            if (!auth.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + auth);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (java.io.OutputStream out = connection.getOutputStream()) { out.write(bytes); }
            int status = connection.getResponseCode();
            boolean success = status >= 200 && status < 300;
            String raw = read(success ? connection.getInputStream() : connection.getErrorStream(), success ? MAX_RESPONSE : 8192);
            if (!success) throw new Failure(status, errorCode(raw));
            return new JSONObject(raw);
        } finally {
            synchronized (active) { active.remove(connection); }
            connection.disconnect();
        }
    }

    private String read(InputStream input, int limit) throws Exception {
        if (input == null) return "";
        try (InputStream stream = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] bytes = new byte[8192];
            int size;
            while ((size = stream.read(bytes)) >= 0) {
                checkRunning();
                if (out.size() + size > limit) throw new IOException("Relay response too large");
                out.write(bytes, 0, size);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    private void checkRunning() throws InterruptedException {
        if (stopped || Thread.currentThread().isInterrupted()) throw new InterruptedException();
    }

    private static String errorCode(String raw) {
        try { return new JSONObject(raw).optString("error", ""); }
        catch (Exception ignored) { return ""; }
    }

    static final class Waiting extends IOException { Waiting(String message) { super(message); } }
    static final class ResultUnknown extends IOException { }
    static final class Failure extends IOException {
        final int status;
        final String code;
        final int phase; // 1: relay HTTP; 2: paired World result. No URLs or content.
        Failure(int status, String code) { this(status, code, 1); }
        Failure(int status, String code, int phase) { this.status = status; this.code = code; this.phase = phase; }
        String hint() {
            if ("daily_image_limit".equals(code)) return "今日图片试用次数已用完";
            if ("daily_audio_limit".equals(code)) return "今日音频试用次数已用完";
            if ("unsupported_trial_media".equals(code)) return "当前中转密钥不支持此文件类型";
            if ("media_object_conflict".equals(code)) return "媒体 ID 与已有内容冲突";
            if ("relay_capacity_full".equals(code)) return "中转服务器繁忙，请稍后重试";
            if (status == 401 || status == 403) return "中转密钥或设备绑定未通过";
            if (status == 429) {
                if ("concurrency_limit".equals(code)) return "中转正在处理请求，请稍等";
                if ("rate_limit".equals(code)) return "中转请求过快，请稍后重试";
                if ("daily_request_limit".equals(code)) return "今日中转请求数已达上限";
                if ("daily_byte_limit".equals(code)) return "今日文字传输预算不足";
                return "中转暂时限制请求，请稍后重试";
            }
            return "中转返回 " + status;
        }
    }
}
