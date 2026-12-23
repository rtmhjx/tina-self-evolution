package net.tina.mobile;

import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A phone-local origin for the official mailbox, carried over the existing Coo connection. */
class WorldPageServer implements AutoCloseable {
    private static final int MIB = 1024 * 1024;
    private static final String COOKIE = "coo_bottle_session";
    private final Settings.Connection connection;
    private final BottleRelayTransport relayTransport;
    private final String routePrefix, actionHeader;
    private final ServerSocket server;
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final CopyOnWriteArrayList<Socket> sockets = new CopyOnWriteArrayList<>();
    private final String nonce;
    private volatile boolean closed;

    WorldPageServer(Settings settings, String routePrefix, String actionHeader) throws Exception {
        if (!routePrefix.startsWith("/v1/") || routePrefix.contains("..") || routePrefix.contains("?")) throw new IllegalArgumentException("Invalid World page prefix");
        this.routePrefix=routePrefix; this.actionHeader=actionHeader;
        this.connection = settings.managementConnection();
        if (connection.publicRelay && !"/v1/bottle".equals(routePrefix)) throw new IllegalArgumentException("Unsupported relay page");
        this.relayTransport = connection.publicRelay ? new BottleRelayTransport(settings.managementSettings(), connection) : null;
        byte[] bytes = new byte[24]; new SecureRandom().nextBytes(bytes);
        nonce = Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        server = new ServerSocket(0, 12, InetAddress.getByName("127.0.0.1"));
        workers.execute(() -> {
            while (!closed) try {
                Socket socket = server.accept(); socket.setSoTimeout(35000); sockets.add(socket);
                workers.execute(() -> handle(socket));
            } catch (Exception error) { if (!closed) break; }
        });
    }

    String url() { return "http://127.0.0.1:" + server.getLocalPort() + "/?nonce=" + nonce; }

    private void handle(Socket socket) {
        boolean initial = false;
        try {
            InputStream input = socket.getInputStream(); OutputStream output = socket.getOutputStream();
            String first = line(input, 8192); if (first == null) return;
            String[] parts = first.split(" ");
            if (parts.length != 3 || !("GET".equals(parts[0]) || "POST".equals(parts[0]))) { reply(output, 405, "text/plain", new byte[0], ""); return; }
            String host = "", origin = "", cookie = "", bottle = "", surface = "", cachedFonts = "", type = "application/json"; int length = 0, total = 0;
            String header;
            while ((header = line(input, 8192)) != null && !header.isEmpty()) {
                total += header.length(); if (total > 32768) throw new IllegalStateException("HEADERS_TOO_LARGE");
                int colon = header.indexOf(':'); if (colon < 0) continue;
                String name = header.substring(0, colon).trim().toLowerCase(Locale.ROOT), value = header.substring(colon + 1).trim();
                switch (name) {
                    case "host": host = value; break;
                    case "origin": origin = value; break;
                    case "cookie": cookie = value; break;
                    case "x-bottle-surface": surface = value; break;
                    case "x-bottle-cached-fonts": cachedFonts = value; break;
                    default: if (name.equals(actionHeader)) bottle = value; break;
                    case "content-type": type = value; break;
                    case "content-length": length = Integer.parseInt(value); break;
                    case "transfer-encoding": if (!value.isEmpty() && !"identity".equalsIgnoreCase(value)) throw new IllegalStateException("ENCODING_UNSUPPORTED"); break;
                }
            }
            String local = "127.0.0.1:" + server.getLocalPort();
            if (!host.equals(local)) { reply(output, 403, "text/plain", new byte[0], ""); return; }
            String raw = parts[1], encoded = raw.split("\\?", 2)[0];
            String path = URLDecoder.decode(encoded.replace("+", "%2B"), "UTF-8");
            if (!path.startsWith("/") || path.startsWith("//") || path.contains("\\") || path.contains("\0") || Arrays.asList(path.split("/")).contains("..")) {
                reply(output, 404, "text/plain", new byte[0], ""); return;
            }
            initial = "GET".equals(parts[0]) && raw.equals("/?nonce=" + nonce);
            boolean authenticated = initial || Arrays.asList(cookie.split(";\\s*")).contains(COOKIE + "=" + nonce);
            if (!authenticated || ("POST".equals(parts[0]) && (!origin.equals("http://" + local) || !"1".equals(bottle)))) {
                reply(output, 403, "text/plain", new byte[0], ""); return;
            }
            if (length < 0 || length > requestLimit(path)) { reply(output, 413, "text/plain", new byte[0], ""); return; }
            byte[] payload = new byte[length]; int read = 0;
            while (read < length) { int count = input.read(payload, read, length - read); if (count < 0) throw new java.io.EOFException(); read += count; }
            String target = initial ? "/" : raw;
            if (relayTransport != null) {
                BottleRelayTransport.Response remote = relayTransport.request(parts[0], target, type, surface, cachedFonts,
                        payload, responseLimit(path));
                int status = remote.status;
                byte[] body = remote.body;
                String mime = remote.contentType;
                String extra = initial ? "Set-Cookie: " + COOKIE + "=" + nonce + "; HttpOnly; SameSite=Strict; Path=/\r\n" : "";
                if (initial && status >= 400) { status = 200; mime = "text/html; charset=utf-8"; body = errorPage(); }
                reply(output, status, mime, body, extra);
                return;
            }
            HttpURLConnection request = CooHttp.open(connection, routePrefix + target);
            try {
                request.setRequestMethod(parts[0]); request.setConnectTimeout(8000); request.setReadTimeout(120000);
                request.setRequestProperty("Authorization", "Bearer " + connection.token());
                if (!surface.isEmpty()) request.setRequestProperty("x-bottle-surface", surface);
                if (!cachedFonts.isEmpty()) request.setRequestProperty("x-bottle-cached-fonts", cachedFonts);
                if ("POST".equals(parts[0])) {
                    request.setDoOutput(true); request.setFixedLengthStreamingMode(payload.length);
                    request.setRequestProperty("Content-Type", type); request.setRequestProperty(actionHeader, "1");
                    try (OutputStream out = request.getOutputStream()) { out.write(payload); }
                }
                int status = request.getResponseCode();
                InputStream upstream = status >= 400 ? request.getErrorStream() : request.getInputStream();
                byte[] body = readResponse(upstream, responseLimit(path));
                String mime = request.getContentType(); if (mime == null) mime = "application/octet-stream";
                String extra = initial ? "Set-Cookie: " + COOKIE + "=" + nonce + "; HttpOnly; SameSite=Strict; Path=/\r\n" : "";
                if (initial && status >= 400) { status = 200; mime = "text/html; charset=utf-8"; body = errorPage(); }
                reply(output, status, mime, body, extra);
            } finally { request.disconnect(); }
        } catch (Exception error) {
            try {
                if (initial) reply(socket.getOutputStream(), 200, "text/html; charset=utf-8", errorPage(),
                        "Set-Cookie: " + COOKIE + "=" + nonce + "; HttpOnly; SameSite=Strict; Path=/\r\n");
                else reply(socket.getOutputStream(), 503, "application/json; charset=utf-8", "{\"ok\":false,\"message\":\"未能确认操作结果，请刷新信箱后查看。\"}".getBytes(StandardCharsets.UTF_8), "");
            }
            catch (Exception ignored) { }
        } finally { sockets.remove(socket); try { socket.close(); } catch (Exception ignored) { } }
    }

    static int requestLimit(String path) {
        String route = path.replaceAll("/+$", "");
        if ("/background".equals(route)) return ((8 * MIB + 2) / 3) * 4 + 128;
        if ("/my-font".equals(route)) return ((32 * MIB + 2) / 3) * 4 + 2048;
        if ("/archive/import".equals(route)) return 32 * MIB;
        return 4096;
    }
    static int responseLimit(String path) {
        if (path.startsWith("/background/")) return 8 * MIB;
        if ("/archive/export".equals(path) || path.startsWith("/my-font/") || path.startsWith("/fonts/") || path.startsWith("/sounds/")) return 32 * MIB;
        return 4 * MIB;
    }
    private static byte[] readResponse(InputStream in, int limit) throws Exception {
        if (in == null) return new byte[0];
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192]; int count;
            while ((count = input.read(buffer)) >= 0) { if (out.size() + count > limit) throw new IllegalStateException("RESPONSE_TOO_LARGE"); out.write(buffer, 0, count); }
            return out.toByteArray();
        }
    }
    private static byte[] errorPage() {
        return ("<!doctype html><html lang=\"zh-CN\"><title>信箱连接暂不可用</title><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
                "<style>body{font:16px system-ui;margin:0;background:#f8f3e5;color:#283331;display:grid;place-items:center;min-height:100vh}" +
                "main{padding:28px;max-width:28rem}h1{font-size:25px}p{line-height:1.7}button{border:0;border-radius:99px;background:#a7d7cb;padding:14px 24px;font-size:16px}</style>" +
                "<main><h1>海边暂时没有回音</h1><p>请确认 Coo 已连接，并已启用漂流瓶 World。</p><button onclick=\"location.reload()\">重新连接</button></main></html>").getBytes(StandardCharsets.UTF_8);
    }
    private static String line(InputStream in, int max) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream(); int c;
        while ((c = in.read()) != -1 && c != '\n') { if (c != '\r') out.write(c); if (out.size() > max) throw new IllegalStateException("REQUEST_TOO_LARGE"); }
        return c == -1 && out.size() == 0 ? null : out.toString(StandardCharsets.US_ASCII.name());
    }
    private static void reply(OutputStream out, int status, String mime, byte[] body, String extra) throws Exception {
        String safeMime = mime.replace("\r", "").replace("\n", "");
        String head = "HTTP/1.1 " + status + (status == 200 ? " OK" : " Error") + "\r\nContent-Type: " + safeMime + "\r\nContent-Length: " + body.length +
                "\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n" + extra + "\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII)); out.write(body); out.flush();
    }
    @Override public void close() {
        closed = true; try { server.close(); } catch (Exception ignored) { }
        if (relayTransport != null) relayTransport.close();
        for (Socket socket : sockets) try { socket.close(); } catch (Exception ignored) { }
        workers.shutdownNow();
    }
}
