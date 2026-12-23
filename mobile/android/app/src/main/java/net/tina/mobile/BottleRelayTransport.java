package net.tina.mobile;

import android.os.SystemClock;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import org.json.JSONObject;

/** Carries one mailbox HTTP request over the paired, device-scoped relay. */
final class BottleRelayTransport implements AutoCloseable {
    private static final int CHUNK = 128 * 1024;
    private static final long RESPONSE_TIMEOUT_MS = 120_000;
    private final PublicRelayClient relay;
    // Leave relay concurrency for chat and the rest of the application.
    private final Semaphore slots = new Semaphore(2, true);
    private final Object peerLock = new Object();
    private volatile boolean peerReady;
    private volatile boolean closed;

    static final class Response {
        final int status;
        final String contentType;
        final byte[] body;
        Response(int status, String contentType, byte[] body) {
            this.status = status; this.contentType = contentType; this.body = body;
        }
    }

    BottleRelayTransport(Settings settings, Settings.Connection connection) {
        relay = new PublicRelayClient(settings, connection);
    }

    private void checkOpen() throws InterruptedException {
        if (closed || Thread.currentThread().isInterrupted()) throw new InterruptedException();
    }

    private void peer() throws Exception {
        if (peerReady) return;
        synchronized (peerLock) {
            checkOpen();
            if (!peerReady) { relay.discover(); peerReady = true; }
        }
    }

    private JSONObject step(String action, String id, JSONObject fields) throws Exception {
        checkOpen();
        JSONObject request = fields == null ? new JSONObject() : fields;
        request.put("action", action).put("transfer_id", id);
        return relay.bottleTransfer(request);
    }

    Response request(String method, String path, String contentType, String surface,
                     String cachedFonts, byte[] body, int maxResponse) throws Exception {
        slots.acquire();
        String id = UUID.randomUUID().toString();
        boolean begun = false, executeAttempted = false, finished = false;
        try {
            checkOpen();
            peer();
            JSONObject start = new JSONObject().put("method", method).put("path", path)
                    .put("content_type", contentType).put("surface", surface)
                    .put("cached_fonts", cachedFonts).put("body_length", body.length);
            JSONObject reply = step("begin", id, start);
            begun = true;
            if (!"upload".equals(reply.optString("phase")) || reply.optInt("next_offset", -1) != 0)
                throw new IOException("Invalid mailbox transfer start");
            for (int offset = 0; offset < body.length;) {
                checkOpen();
                int end = Math.min(offset + CHUNK, body.length);
                byte[] part = Arrays.copyOfRange(body, offset, end);
                reply = step("append", id, new JSONObject().put("offset", offset)
                        .put("data_base64", Base64.encodeToString(part, Base64.NO_WRAP)));
                if (reply.optInt("next_offset", -1) != end) throw new IOException("Invalid mailbox upload receipt");
                offset = end;
            }
            // Once sent, never replay execute: a letter may already have been sent.
            executeAttempted = true;
            reply = step("execute", id, null);
            if (!"executing".equals(reply.optString("phase")) && !"ready".equals(reply.optString("phase")))
                throw new IOException("Invalid mailbox execution receipt");
            long deadline = SystemClock.elapsedRealtime() + RESPONSE_TIMEOUT_MS;
            ByteArrayOutputStream result = new ByteArrayOutputStream();
            int status = -1, total = -1;
            String mime = null, expectedDigest = null;
            // The relay may return one whole background image to verify and
            // charge the image once before making any bytes visible.
            int maxChunk = "GET".equals(method) && path.startsWith("/background/") ? 8 * 1024 * 1024 : CHUNK;
            while (true) {
                checkOpen();
                if (SystemClock.elapsedRealtime() >= deadline) throw new IOException("Mailbox request timed out");
                reply = step("read", id, new JSONObject().put("offset", result.size()));
                String phase = reply.optString("phase");
                if ("executing".equals(phase)) { Thread.sleep(400); continue; }
                if (!"ready".equals(phase)) throw new IOException("Invalid mailbox response state");
                int currentStatus = reply.getInt("status"), currentTotal = reply.getInt("total_bytes");
                String currentMime = reply.getString("content_type"), currentDigest = reply.getString("sha256");
                if (currentStatus < 100 || currentStatus > 599 || currentTotal < 0 || currentTotal > maxResponse ||
                        !currentDigest.matches("[a-f0-9]{64}") || currentMime.length() > 256 ||
                        currentMime.indexOf('\r') >= 0 || currentMime.indexOf('\n') >= 0 ||
                        reply.getInt("offset") != result.size()) throw new IOException("Invalid mailbox response metadata");
                if (total < 0) { status=currentStatus; total=currentTotal; mime=currentMime; expectedDigest=currentDigest; }
                else if (status != currentStatus || total != currentTotal || !mime.equals(currentMime) || !expectedDigest.equals(currentDigest))
                    throw new IOException("Mailbox response changed between chunks");
                String encoded = reply.getString("data_base64");
                if (encoded.length() > ((maxChunk + 2) / 3) * 4) throw new IOException("Mailbox response chunk too large");
                byte[] chunk;
                try { chunk = Base64.decode(encoded, Base64.DEFAULT); }
                catch (IllegalArgumentException invalid) { throw new IOException("Invalid mailbox response chunk", invalid); }
                if (chunk.length > maxChunk || result.size() + chunk.length > total || (chunk.length == 0 && result.size() < total))
                    throw new IOException("Invalid mailbox response length");
                result.write(chunk);
                boolean done = reply.getBoolean("done");
                if (done != (result.size() == total)) throw new IOException("Invalid mailbox response ending");
                if (done) break;
            }
            byte[] bytes = result.toByteArray();
            if (!hex(MessageDigest.getInstance("SHA-256").digest(bytes)).equals(expectedDigest))
                throw new IOException("Mailbox response integrity mismatch");
            finished = true;
            return new Response(status, mime, bytes);
        } finally {
            // For an uncertain execute preserve the receipt until server expiry. Never replay it.
            if (begun && (!executeAttempted || finished) && !closed && !Thread.currentThread().isInterrupted()) {
                try { step("discard", id, null); } catch (Exception ignored) { }
            }
            slots.release();
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) value.append(String.format(Locale.ROOT, "%02x", b & 255));
        return value.toString();
    }

    @Override public void close() { closed = true; relay.close(); }
}
