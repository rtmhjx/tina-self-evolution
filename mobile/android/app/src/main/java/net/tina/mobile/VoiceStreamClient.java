package net.tina.mobile;

import org.json.JSONObject;

import java.security.MessageDigest;
import java.util.Locale;

/**
 * Pure JVM-testable v87 TTS stream capability discovery, route decision, header parsing,
 * 2-byte PCM alignment, fallback budget and safety gate state machine.
 *
 * 服务端契约（W-627 / CooDock 8-w469）：
 *  - GET /v1/health -> media_stream: true
 *  - 回执 auto_tts: { ok, streamed: true, stream_url, mime, format, sample_rate, channels }
 *  - GET /v1/media/stream?id=&device_id= -> 200 audio/L16;rate=24000;channels=1 裸 PCM (chunked)
 *  - 服务端流失败回退：200 audio/mp4 + X-TTS-Stream: fallback
 *  - 非 200 / 超时 / 断流 / X-Audio-Format 非预期 -> 回退 GET /v1/media?id=&device_id=
 */
final class VoiceStreamClient {
    static final int DEFAULT_SAMPLE_RATE = 24000;
    static final int DEFAULT_CHANNELS = 1;
    static final long FALLBACK_RETRY_DELAY_MS = 200L;
    static final int MAX_FALLBACK_ATTEMPTS = 2;
    static final String STREAM_PATH_PREFIX = "/v1/media/stream";
    static final String MEDIA_PATH = "/v1/media";
    static final String PCM_CACHE_MIME = "audio/L16";
    static final String MP4_MIME = "audio/mp4";

    enum Route {
        STREAM_PCM,
        STREAM_MP4_FALLBACK,
        MEDIA_FETCH,
        TEXT_ONLY
    }

    static final class StreamDecision {
        final Route route;
        final String streamUrl;
        final String mediaId;
        final int sampleRate;
        final int channels;
        final String reason;

        StreamDecision(Route route, String streamUrl, String mediaId, int sampleRate, int channels, String reason) {
            this.route = route;
            this.streamUrl = streamUrl;
            this.mediaId = mediaId;
            this.sampleRate = sampleRate;
            this.channels = channels;
            this.reason = reason;
        }
    }

    static final class AlignmentResult {
        final byte[] aligned;
        final byte[] remainder;

        AlignmentResult(byte[] aligned, byte[] remainder) {
            this.aligned = aligned;
            this.remainder = remainder;
        }
    }

    private VoiceStreamClient() {}

    static boolean supportsMediaStream(JSONObject health) {
        return health != null && health.optBoolean("media_stream", false);
    }

    /** 仅直连 HTTP（Bearer）通道能承载 chunked 裸 PCM；公网中继与阿里云通道走原 /v1/media。 */
    static boolean isDirectChannel(boolean publicRelay, boolean cloudDock) {
        return !publicRelay && !cloudDock;
    }

    static String buildStreamUrl(String messageId, String deviceId) {
        String id = messageId == null ? "" : messageId.trim();
        String dev = deviceId == null ? "" : deviceId.trim();
        if (id.isEmpty() || dev.isEmpty()) return "";
        return STREAM_PATH_PREFIX + "?id=" + encodeQuery(id) + "&device_id=" + encodeQuery(dev);
    }

    static String buildMediaUrl(String messageId, String deviceId) {
        String id = messageId == null ? "" : messageId.trim();
        String dev = deviceId == null ? "" : deviceId.trim();
        if (id.isEmpty() || dev.isEmpty()) return "";
        return MEDIA_PATH + "?id=" + encodeQuery(id) + "&device_id=" + encodeQuery(dev);
    }

    /** 只接受同源相对路径 /v1/media/stream[?...]；绝对 URL、其它路径与换行一律拒绝，避免 Bearer 泄漏。 */
    static boolean isSafeStreamPath(String path) {
        if (path == null) return false;
        String value = path;
        if (value.isEmpty() || !value.startsWith(STREAM_PATH_PREFIX)) return false;
        if (value.length() > STREAM_PATH_PREFIX.length()) {
            char next = value.charAt(STREAM_PATH_PREFIX.length());
            if (next != '?') return false;
        }
        return value.indexOf("://") < 0 && value.indexOf('\\') < 0 && value.indexOf('\r') < 0
                && value.indexOf('\n') < 0 && value.indexOf("..") < 0;
    }

    static String resolveStreamPath(String rawUrl, String messageId, String deviceId) {
        String raw = rawUrl == null ? "" : rawUrl.trim();
        if (raw.isEmpty()) return buildStreamUrl(messageId, deviceId);
        return isSafeStreamPath(raw) ? raw : "";
    }

    static StreamDecision decideRoute(
            boolean serverMediaStream,
            boolean directChannel,
            JSONObject autoTts,
            String messageId,
            String deviceId,
            boolean muted,
            boolean voiceEnabled,
            int audioMode,
            boolean bluetoothConnected,
            boolean allowSpeaker) {
        String id = messageId == null ? "" : messageId.trim();
        String dev = deviceId == null ? "" : deviceId.trim();
        if (!voiceEnabled || muted) {
            return new StreamDecision(Route.TEXT_ONLY, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "muted");
        }
        if (VoiceAlertPolicy.isCallOrVoiceActive(audioMode)) {
            return new StreamDecision(Route.TEXT_ONLY, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "in_call");
        }
        if (!bluetoothConnected && !allowSpeaker) {
            return new StreamDecision(Route.TEXT_ONLY, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "no_output");
        }
        if (id.isEmpty() || dev.isEmpty()) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "missing_id");
        }
        if (!directChannel) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "relay_or_cloud");
        }
        if (!serverMediaStream) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "server_no_media_stream");
        }
        if (autoTts == null) {
            // 旧服务端/feed 行不带 auto_tts 时：能力位已置 true，先探测流端点；404/非 PCM 自动回退 /v1/media。
            return new StreamDecision(Route.STREAM_PCM, buildStreamUrl(id, dev), id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "stream_probe");
        }
        if (autoTts.has("ok") && !autoTts.optBoolean("ok", false)) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "auto_tts_not_ok");
        }
        if (autoTts.has("streamed") && !autoTts.optBoolean("streamed", false)) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "not_streamed");
        }
        String rawUrl = autoTts.optString("stream_url", "").trim();
        String streamUrl = resolveStreamPath(rawUrl, id, dev);
        if (streamUrl.isEmpty()) {
            return new StreamDecision(Route.MEDIA_FETCH, "", id, DEFAULT_SAMPLE_RATE, DEFAULT_CHANNELS, "unsafe_stream_url");
        }
        String mime = autoTts.optString("mime", "");
        int rate = parseSampleRate(mime, autoTts.optInt("sample_rate", DEFAULT_SAMPLE_RATE));
        int ch = parseChannels(mime, autoTts.optInt("channels", DEFAULT_CHANNELS));
        return new StreamDecision(Route.STREAM_PCM, streamUrl, id, rate, ch, "stream_ready");
    }

    static Route classifyStreamResponse(int httpStatus, String contentType, String streamHeader) {
        return classifyStreamResponse(httpStatus, contentType, streamHeader, "");
    }

    static Route classifyStreamResponse(int httpStatus, String contentType, String streamHeader, String audioFormat) {
        if (httpStatus != 200) {
            return Route.MEDIA_FETCH;
        }
        String ct = lower(contentType);
        String hdr = lower(streamHeader);
        String fmt = lower(audioFormat);
        if ("fallback".equals(hdr) || ct.startsWith("audio/mp4") || ct.startsWith("audio/m4a")
                || ct.startsWith("audio/x-m4a") || "m4a".equals(fmt)) {
            return Route.STREAM_MP4_FALLBACK;
        }
        if ("pcm_s16le".equals(fmt) || ct.startsWith("audio/l16") || ct.startsWith("audio/pcm")) {
            return Route.STREAM_PCM;
        }
        return Route.MEDIA_FETCH;
    }

    static int parseSampleRate(String mime, int headerRate) {
        if (mime != null) {
            String lower = mime.toLowerCase(Locale.ROOT);
            int idx = lower.indexOf("rate=");
            if (idx >= 0) {
                String tail = lower.substring(idx + 5);
                int semi = tail.indexOf(';');
                String num = (semi >= 0 ? tail.substring(0, semi) : tail).trim();
                try {
                    int parsed = Integer.parseInt(num);
                    if (parsed >= 8000 && parsed <= 96000) return parsed;
                } catch (NumberFormatException ignored) {}
            }
        }
        if (headerRate >= 8000 && headerRate <= 96000) return headerRate;
        return DEFAULT_SAMPLE_RATE;
    }

    static int headerSampleRate(String rawHeader) {
        int parsed = parsePositiveInt(rawHeader);
        return (parsed >= 8000 && parsed <= 96000) ? parsed : DEFAULT_SAMPLE_RATE;
    }

    static int parseChannels(String mime, int headerChannels) {
        if (mime != null) {
            String lower = mime.toLowerCase(Locale.ROOT);
            int idx = lower.indexOf("channels=");
            if (idx >= 0) {
                String tail = lower.substring(idx + 9);
                int semi = tail.indexOf(';');
                String num = (semi >= 0 ? tail.substring(0, semi) : tail).trim();
                try {
                    int parsed = Integer.parseInt(num);
                    if (parsed == 1 || parsed == 2) return parsed;
                } catch (NumberFormatException ignored) {}
            }
        }
        if (headerChannels == 1 || headerChannels == 2) return headerChannels;
        return DEFAULT_CHANNELS;
    }

    static int headerChannels(String rawHeader) {
        int parsed = parsePositiveInt(rawHeader);
        return (parsed == 1 || parsed == 2) ? parsed : DEFAULT_CHANNELS;
    }

    /** 裸 PCM 必须是 16-bit little-endian：奇数尾部 1 字节进 carry，等下一块拼接后再喂给 AudioTrack。 */
    static AlignmentResult alignPcm16Chunks(byte[] carry, byte[] chunk) {
        int carryLen = carry == null ? 0 : carry.length;
        int chunkLen = chunk == null ? 0 : chunk.length;
        int total = carryLen + chunkLen;
        if (total == 0) {
            return new AlignmentResult(new byte[0], new byte[0]);
        }
        byte[] combined = new byte[total];
        if (carryLen > 0) System.arraycopy(carry, 0, combined, 0, carryLen);
        if (chunkLen > 0) System.arraycopy(chunk, 0, combined, carryLen, chunkLen);
        int alignedLen = total - (total % 2);
        byte[] aligned = new byte[alignedLen];
        if (alignedLen > 0) System.arraycopy(combined, 0, aligned, 0, alignedLen);
        int remLen = total - alignedLen;
        byte[] rem = new byte[remLen];
        if (remLen > 0) System.arraycopy(combined, alignedLen, rem, 0, remLen);
        return new AlignmentResult(aligned, rem);
    }

    /** 流结束：残留的半个采样丢弃（不发 1 字节噪声）。 */
    static byte[] discardTrailingHalfSample(byte[] remainder) {
        return new byte[0];
    }

    static boolean isRawPcmMime(String mime) {
        String m = lower(mime);
        return m.startsWith("audio/l16") || m.startsWith("audio/pcm") || m.startsWith("audio/x-pcm");
    }

    static boolean shouldAbortForInterrupt(boolean muted, boolean voiceEnabled, int audioMode, boolean noisyOrBtDisconnected) {
        if (!voiceEnabled || muted) return true;
        if (VoiceAlertPolicy.isCallOrVoiceActive(audioMode)) return true;
        return noisyOrBtDisconnected;
    }

    /** 1-based failedAttempt：第 1 次失败后允许再试 1 次（间隔 200ms），第 2 次失败即放弃。 */
    static boolean shouldRetryMediaFetch(int failedAttempt) {
        return failedAttempt >= 1 && failedAttempt < MAX_FALLBACK_ATTEMPTS;
    }

    static long fallbackDelayMs(int failedAttempt) {
        return failedAttempt >= 1 ? FALLBACK_RETRY_DELAY_MS : 0L;
    }

    /** 流完成 → 不回退；被安全门（静音/通话/蓝牙断连/主动停止）打断 → 不回退；其余失败 → 回退 /v1/media。 */
    static boolean shouldFallbackToMedia(boolean completed, boolean abortedBySafetyGate) {
        return !completed && !abortedBySafetyGate;
    }

    static boolean sha256Matches(byte[] bytes, String expectedHex) {
        String expected = expectedHex == null ? "" : expectedHex.trim().toLowerCase(Locale.ROOT);
        if (expected.isEmpty()) return true;
        if (bytes == null || bytes.length == 0) return false;
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : hash) sb.append(String.format(Locale.ROOT, "%02x", b & 255));
            return expected.equals(sb.toString());
        } catch (Exception unavailable) {
            return false;
        }
    }

    private static String lower(String value) {
        return value == null ? "" : value.trim().toLowerCase(Locale.ROOT);
    }

    private static int parsePositiveInt(String raw) {
        if (raw == null) return -1;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return -1;
        try {
            return Integer.parseInt(trimmed);
        } catch (NumberFormatException invalid) {
            return -1;
        }
    }

    private static String encodeQuery(String value) {
        try {
            return java.net.URLEncoder.encode(value, java.nio.charset.StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return value;
        }
    }
}
