package net.tina.mobile;

import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Local hardware/file ingress. It only saves audio; receiving audio never wakes a model. */
final class AudioRelayHttpServer implements AutoCloseable {
    static final String PROTOCOL = "tina-audio/1";
    private static final int MAX_HEADERS = 16 * 1024;
    private static final long MAX_BODY = 128L * 1024 * 1024;
    private final int requestedPort;
    private final String receiverToken;
    private final AudioRelayStore store;
    private final Runnable onAccepted;
    private final Set<Socket> clients = ConcurrentHashMap.newKeySet();
    private volatile ServerSocket listener;
    private volatile ThreadPoolExecutor workers;

    AudioRelayHttpServer(int port, String receiverToken, AudioRelayStore store, Runnable onAccepted) {
        if (port < 0 || port > 65535 || receiverToken == null || receiverToken.trim().isEmpty()) {
            throw new IllegalArgumentException("接收端口或密钥无效");
        }
        this.requestedPort = port; this.receiverToken = receiverToken;
        this.store = store; this.onAccepted = onAccepted;
    }

    synchronized void start() throws IOException {
        if (isRunning()) return;
        ServerSocket server = new ServerSocket();
        try {
            server.setReuseAddress(true);
            server.bind(new java.net.InetSocketAddress(requestedPort), 8);
        } catch (IOException error) { server.close(); throw error; }
        ThreadPoolExecutor pool = new ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(4), task -> {
                    Thread thread = new Thread(task, "tina-audio-ingress"); thread.setDaemon(true); return thread;
                });
        listener = server; workers = pool;
        Thread acceptor = new Thread(() -> acceptLoop(server, pool), "tina-audio-accept");
        acceptor.setDaemon(true); acceptor.start();
    }

    boolean isRunning() { ServerSocket current = listener; return current != null && !current.isClosed(); }
    boolean hasActiveRequests() { return !clients.isEmpty(); }
    int port() { ServerSocket current = listener; return current == null ? requestedPort : current.getLocalPort(); }

    private void acceptLoop(ServerSocket server, ThreadPoolExecutor pool) {
        try {
            while (!server.isClosed()) {
                Socket client = server.accept();
                client.setSoTimeout(15_000); clients.add(client);
                try { pool.execute(() -> handle(client)); }
                catch (RejectedExecutionException busy) { clients.remove(client); client.close(); }
            }
        } catch (IOException stopped) {
            // close() interrupts accept. No message body or credential is logged.
        } finally {
            try { server.close(); } catch (IOException ignored) { }
        }
    }

    @Override public synchronized void close() {
        ServerSocket current = listener; listener = null;
        if (current != null) try { current.close(); } catch (IOException ignored) { }
        ThreadPoolExecutor pool = workers; workers = null;
        if (pool != null) pool.shutdownNow();
        for (Socket client : clients) try { client.close(); } catch (IOException ignored) { }
        clients.clear();
    }

    private void handle(Socket client) {
        try (Socket socket = client) {
            OutputStream output = socket.getOutputStream();
            try {
                InputStream input = socket.getInputStream();
                Request request = readHeaders(input);
                if (!("Bearer " + receiverToken).equals(request.headers.get("authorization"))) {
                    respond(output, 401, error("接收密钥未通过")); return;
                }
                if ("GET".equals(request.method) && "/v1/audio/health".equals(request.path)) {
                    respond(output, 200, new JSONObject().put("protocol", PROTOCOL).put("status", "ready")); return;
                }
                if (!"POST".equals(request.method) || !"/v1/audio/chunks".equals(request.path)) {
                    respond(output, 404, error("音频接口不存在")); return;
                }
                String rawLength = request.headers.get("content-length");
                if (rawLength == null || !rawLength.matches("[0-9]{1,12}") || request.headers.containsKey("transfer-encoding")) {
                    throw new BadRequest("需要固定 Content-Length，不接受分块请求");
                }
                long length = Long.parseLong(rawLength);
                if (length < 1 || length > MAX_BODY) { respond(output, 413, error("音频片段需在 128 MiB 以内")); return; }
                String encoded = request.headers.get("x-tina-audio-meta");
                if (encoded == null) throw new BadRequest("缺少音频来源信息");
                JSONObject metadata;
                try { metadata = new JSONObject(new String(Base64.decode(encoded, Base64.NO_WRAP), StandardCharsets.UTF_8)); }
                catch (Exception invalid) { throw new BadRequest("音频来源信息无法解析"); }
                AudioChunk chunk = AudioChunk.parse(metadata);
                FixedBody body = new FixedBody(input, length);
                AudioRelayStore.Receipt receipt;
                try { receipt = store.accept(chunk, body, length); }
                catch (AudioRelayStore.ConflictException conflict) { respond(output, 409, error("同一音频身份出现不同原始内容")); return; }
                catch (EOFException incomplete) { throw new BadRequest("音频未传完，未确认保存"); }
                catch (SocketTimeoutException timedOut) { throw new BadRequest("音频接收超时，未确认保存"); }
                catch (SocketException interrupted) { throw new BadRequest("音频连接中断，未确认保存"); }
                catch (IOException storage) { respond(output, 507, error("手机空间不足或暂时无法写入，原设备应保留片段")); return; }
                if (body.remaining != 0) throw new BadRequest("音频未传完，未确认保存");
                respond(output, 200, receipt.toJson());
                // A UI refresh failure must not append a second response to a durable receipt.
                if (onAccepted != null) try { onAccepted.run(); } catch (RuntimeException ignored) { }
            } catch (BadRequest | IllegalArgumentException invalid) {
                respond(output, 400, error(invalid instanceof BadRequest ? invalid.getMessage() : "音频参数或文件格式无效"));
            } catch (EOFException | SocketTimeoutException incomplete) {
                respond(output, 400, error("请求未传完，未确认保存"));
            } catch (Exception invalid) {
                respond(output, 400, error("音频请求无法处理，未确认保存"));
            }
        } catch (IOException disconnected) {
            // Caller can retry the same source/recording/sequence after a lost receipt.
        } finally { clients.remove(client); }
    }

    private static Request readHeaders(InputStream input) throws IOException, BadRequest {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream(); int suffix = 0;
        while (buffer.size() < MAX_HEADERS) {
            int next = input.read();
            if (next < 0) throw new EOFException();
            buffer.write(next);
            suffix = (suffix << 8) | next;
            if (suffix == 0x0d0a0d0a) break;
        }
        if (suffix != 0x0d0a0d0a) throw new BadRequest("请求头超过 16 KiB");
        String[] lines = buffer.toString(StandardCharsets.ISO_8859_1.name()).split("\r\n");
        String[] first = lines[0].split(" ");
        if (first.length != 3 || first[1].length() > 2048 || !"HTTP/1.1".equals(first[2])) throw new BadRequest("需要 HTTP/1.1 请求");
        Map<String, String> headers = new HashMap<>();
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon < 1 || Character.isWhitespace(lines[i].charAt(0))) throw new BadRequest("请求头无效");
            String name = lines[i].substring(0, colon).toLowerCase(Locale.ROOT);
            if (!name.matches("[a-z0-9-]+") || headers.containsKey(name)) throw new BadRequest("重复或无效请求头");
            headers.put(name, lines[i].substring(colon + 1).trim());
        }
        if (headers.containsKey("expect")) throw new BadRequest("不接受 Expect 握手，请直接发送固定长度内容");
        return new Request(first[0], first[1].split("\\?", 2)[0], headers);
    }

    private static JSONObject error(String message) {
        JSONObject result = new JSONObject();
        try { result.put("protocol", PROTOCOL).put("durable", false).put("error", message); }
        catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
        return result;
    }
    private static void respond(OutputStream output, int status, JSONObject json) throws IOException {
        byte[] bytes = json.toString().getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : status == 400 ? "Bad Request" : status == 401 ? "Unauthorized"
                : status == 404 ? "Not Found" : status == 409 ? "Conflict" : status == 413 ? "Content Too Large" : "Insufficient Storage";
        output.write(("HTTP/1.1 " + status + " " + reason + "\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                + bytes.length + "\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        output.write(bytes); output.flush();
    }
    private static final class Request {
        final String method, path; final Map<String, String> headers;
        Request(String method, String path, Map<String, String> headers) { this.method = method; this.path = path; this.headers = headers; }
    }
    private static final class BadRequest extends Exception { BadRequest(String message) { super(message); } }
    private static final class FixedBody extends InputStream {
        final InputStream source; long remaining;
        FixedBody(InputStream source, long remaining) { this.source = source; this.remaining = remaining; }
        @Override public int read() throws IOException {
            if (remaining == 0) return -1;
            int value = source.read(); if (value < 0) throw new EOFException("incomplete audio"); remaining--; return value;
        }
        @Override public int read(byte[] bytes, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (remaining == 0) return -1;
            int count = source.read(bytes, offset, (int) Math.min(length, remaining));
            if (count < 0) throw new EOFException("incomplete audio"); remaining -= count; return count;
        }
    }
}
