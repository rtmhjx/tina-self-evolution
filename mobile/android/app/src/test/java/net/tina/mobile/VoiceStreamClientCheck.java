package net.tina.mobile;

import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** Pure JVM policy tests for v87 streaming TTS client (no Android classes required). */
public final class VoiceStreamClientCheck {
    private static JSONObject streamingAutoTts() throws Exception {
        return new JSONObject()
                .put("ok", true)
                .put("streamed", true)
                .put("stream_id", "r1")
                .put("stream_url", "/v1/media/stream?id=r1&device_id=d1")
                .put("mime", "audio/L16;rate=24000;channels=1")
                .put("format", "pcm_s16le")
                .put("sample_rate", 24000)
                .put("channels", 1);
    }

    @Test
    public void capabilityDiscoveryDefaultsFalse() throws Exception {
        assertFalse(VoiceStreamClient.supportsMediaStream(null));
        assertFalse(VoiceStreamClient.supportsMediaStream(new JSONObject("{\"ok\":true}")));
        assertFalse(VoiceStreamClient.supportsMediaStream(new JSONObject("{\"ok\":true,\"media_stream\":false}")));
        assertTrue(VoiceStreamClient.supportsMediaStream(new JSONObject("{\"ok\":true,\"media_stream\":true}")));
        assertTrue(VoiceStreamClient.isDirectChannel(false, false));
        assertFalse(VoiceStreamClient.isDirectChannel(true, false));
        assertFalse(VoiceStreamClient.isDirectChannel(false, true));
    }

    @Test
    public void routeDecisionRespectsCapabilityAndSafetyGates() throws Exception {
        JSONObject autoTts = streamingAutoTts();
        VoiceStreamClient.StreamDecision ok = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertEquals(VoiceStreamClient.Route.STREAM_PCM, ok.route);
        assertEquals("/v1/media/stream?id=r1&device_id=d1", ok.streamUrl);
        assertEquals(24000, ok.sampleRate);
        assertEquals(1, ok.channels);
        assertEquals("stream_ready", ok.reason);

        VoiceStreamClient.StreamDecision disabled = VoiceStreamClient.decideRoute(
                false, true, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH, disabled.route);
        assertEquals("server_no_media_stream", disabled.reason);

        VoiceStreamClient.StreamDecision relay = VoiceStreamClient.decideRoute(
                true, false, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH, relay.route);
        assertEquals("relay_or_cloud", relay.reason);

        VoiceStreamClient.StreamDecision muted = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", true, true,
                VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertEquals(VoiceStreamClient.Route.TEXT_ONLY, muted.route);
        assertEquals("muted", muted.reason);

        VoiceStreamClient.StreamDecision voiceDisabled = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", false, false,
                VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertEquals(VoiceStreamClient.Route.TEXT_ONLY, voiceDisabled.route);

        VoiceStreamClient.StreamDecision inCall = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_IN_CALL, true, true);
        assertEquals(VoiceStreamClient.Route.TEXT_ONLY, inCall.route);
        assertEquals("in_call", inCall.reason);

        VoiceStreamClient.StreamDecision inComm = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_IN_COMMUNICATION, true, true);
        assertEquals(VoiceStreamClient.Route.TEXT_ONLY, inComm.route);

        VoiceStreamClient.StreamDecision noOutput = VoiceStreamClient.decideRoute(
                true, true, autoTts, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, false, false);
        assertEquals(VoiceStreamClient.Route.TEXT_ONLY, noOutput.route);
        assertEquals("no_output", noOutput.reason);
    }

    @Test
    public void routeDecisionProbeAndUrlSanitising() throws Exception {
        VoiceStreamClient.StreamDecision probe = VoiceStreamClient.decideRoute(
                true, true, null, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true);
        assertEquals(VoiceStreamClient.Route.STREAM_PCM, probe.route);
        assertEquals("stream_probe", probe.reason);
        assertEquals("/v1/media/stream?id=r1&device_id=d1", probe.streamUrl);

        JSONObject notStreamed = streamingAutoTts().put("streamed", false);
        VoiceStreamClient.StreamDecision legacy = VoiceStreamClient.decideRoute(
                true, true, notStreamed, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true);
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH, legacy.route);
        assertEquals("not_streamed", legacy.reason);

        JSONObject notOk = streamingAutoTts().put("ok", false);
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH, VoiceStreamClient.decideRoute(
                true, true, notOk, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true).route);

        JSONObject absolute = streamingAutoTts().put("stream_url", "https://evil.example/v1/media/stream?id=r1");
        VoiceStreamClient.StreamDecision unsafeAbs = VoiceStreamClient.decideRoute(
                true, true, absolute, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true);
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH, unsafeAbs.route);
        assertEquals("unsafe_stream_url", unsafeAbs.reason);

        JSONObject otherPath = streamingAutoTts().put("stream_url", "/v1/admin?x=1");
        assertEquals("unsafe_stream_url", VoiceStreamClient.decideRoute(
                true, true, otherPath, "r1", "d1", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true).reason);

        JSONObject blankUrl = streamingAutoTts().put("stream_url", "");
        VoiceStreamClient.StreamDecision rebuilt = VoiceStreamClient.decideRoute(
                true, true, blankUrl, "reply-abc", "mate70", false, true,
                VoiceAlertPolicy.MODE_NORMAL, true, true);
        assertEquals(VoiceStreamClient.Route.STREAM_PCM, rebuilt.route);
        assertEquals("/v1/media/stream?id=reply-abc&device_id=mate70", rebuilt.streamUrl);

        assertFalse(VoiceStreamClient.isSafeStreamPath("/v1/media/streamX?id=1"));
        assertFalse(VoiceStreamClient.isSafeStreamPath("/v1/media/stream\r\nX: 1"));
        assertTrue(VoiceStreamClient.isSafeStreamPath("/v1/media/stream?id=r1&device_id=d1"));
    }

    @Test
    public void contentTypeBranchAndFallback() {
        assertEquals(VoiceStreamClient.Route.STREAM_PCM,
                VoiceStreamClient.classifyStreamResponse(200, "audio/L16;rate=24000;channels=1", "pcm_s16le"));
        assertEquals(VoiceStreamClient.Route.STREAM_PCM,
                VoiceStreamClient.classifyStreamResponse(200, "application/octet-stream", "", "pcm_s16le"));
        assertEquals(VoiceStreamClient.Route.STREAM_PCM,
                VoiceStreamClient.classifyStreamResponse(200, "AUDIO/L16", ""));
        assertEquals(VoiceStreamClient.Route.STREAM_MP4_FALLBACK,
                VoiceStreamClient.classifyStreamResponse(200, "audio/mp4", "fallback"));
        assertEquals(VoiceStreamClient.Route.STREAM_MP4_FALLBACK,
                VoiceStreamClient.classifyStreamResponse(200, "application/octet-stream", "fallback", "m4a"));
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH,
                VoiceStreamClient.classifyStreamResponse(404, "application/json", ""));
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH,
                VoiceStreamClient.classifyStreamResponse(401, "audio/L16", ""));
        assertEquals(VoiceStreamClient.Route.MEDIA_FETCH,
                VoiceStreamClient.classifyStreamResponse(200, "text/html", ""));
    }

    @Test
    public void headerRateAndChannelParsing() {
        assertEquals(24000, VoiceStreamClient.headerSampleRate("24000"));
        assertEquals(24000, VoiceStreamClient.headerSampleRate(null));
        assertEquals(24000, VoiceStreamClient.headerSampleRate("garbage"));
        assertEquals(24000, VoiceStreamClient.headerSampleRate("1000"));
        assertEquals(48000, VoiceStreamClient.headerSampleRate(" 48000 "));
        assertEquals(1, VoiceStreamClient.headerChannels(null));
        assertEquals(2, VoiceStreamClient.headerChannels("2"));
        assertEquals(1, VoiceStreamClient.headerChannels("6"));

        assertEquals(16000, VoiceStreamClient.parseSampleRate("audio/L16;rate=16000;channels=2", 24000));
        assertEquals(2, VoiceStreamClient.parseChannels("audio/L16;rate=16000;channels=2", 1));
        assertEquals(48000, VoiceStreamClient.parseSampleRate("audio/L16", 48000));
        assertEquals(VoiceStreamClient.DEFAULT_SAMPLE_RATE, VoiceStreamClient.parseSampleRate("audio/L16;rate=999999", -1));
        assertEquals(VoiceStreamClient.DEFAULT_CHANNELS, VoiceStreamClient.parseChannels(null, 9));
    }

    @Test
    public void oddChunkTwoByteAlignment() {
        VoiceStreamClient.AlignmentResult r1 = VoiceStreamClient.alignPcm16Chunks(null, new byte[]{1, 2, 3});
        assertArrayEquals(new byte[]{1, 2}, r1.aligned);
        assertArrayEquals(new byte[]{3}, r1.remainder);

        VoiceStreamClient.AlignmentResult r2 = VoiceStreamClient.alignPcm16Chunks(r1.remainder, new byte[]{4, 5});
        assertArrayEquals(new byte[]{3, 4}, r2.aligned);
        assertArrayEquals(new byte[]{5}, r2.remainder);

        // 多块奇数长度（3,5,7,2）重排后与原始字节流完全一致（总长 17 -> 对齐 16 字节，尾部 1 字节丢弃）。
        byte[] source = new byte[17];
        for (int i = 0; i < source.length; i++) source[i] = (byte) (i + 1);
        int[] sizes = {3, 5, 7, 2};
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] carry = null;
        int offset = 0;
        for (int size : sizes) {
            byte[] chunk = new byte[size];
            System.arraycopy(source, offset, chunk, 0, Math.min(size, source.length - offset));
            offset += size;
            VoiceStreamClient.AlignmentResult aligned = VoiceStreamClient.alignPcm16Chunks(carry, chunk);
            out.write(aligned.aligned, 0, aligned.aligned.length);
            carry = aligned.remainder;
        }
        byte[] result = out.toByteArray();
        assertEquals(16, result.length);
        assertEquals(0, result.length % 2);
        byte[] expected = new byte[16];
        System.arraycopy(source, 0, expected, 0, 16);
        assertArrayEquals(expected, result);
        assertEquals(1, carry.length);
        assertTrue(carry[0] != 0 || source[16] == 0);
        assertEquals(0, VoiceStreamClient.discardTrailingHalfSample(carry).length);
    }

    @Test
    public void fallbackRetryBudgetAndDecision() {
        assertTrue(VoiceStreamClient.shouldRetryMediaFetch(1));
        assertFalse(VoiceStreamClient.shouldRetryMediaFetch(2));
        assertFalse(VoiceStreamClient.shouldRetryMediaFetch(0));
        assertEquals(VoiceStreamClient.FALLBACK_RETRY_DELAY_MS, VoiceStreamClient.fallbackDelayMs(1));
        assertEquals(0L, VoiceStreamClient.fallbackDelayMs(0));
        assertTrue(VoiceStreamClient.shouldFallbackToMedia(false, false));
        assertFalse(VoiceStreamClient.shouldFallbackToMedia(true, false));
        assertFalse(VoiceStreamClient.shouldFallbackToMedia(false, true));
        assertEquals(2, VoiceStreamClient.MAX_FALLBACK_ATTEMPTS);
        assertTrue(VoiceStreamClient.isRawPcmMime("audio/L16;rate=24000;channels=1"));
        assertTrue(VoiceStreamClient.isRawPcmMime("audio/pcm"));
        assertFalse(VoiceStreamClient.isRawPcmMime("audio/mp4"));
        assertTrue(VoiceStreamClient.sha256Matches("abc".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        assertTrue(VoiceStreamClient.sha256Matches("abc".getBytes(java.nio.charset.StandardCharsets.UTF_8), ""));
        assertTrue(VoiceStreamClient.sha256Matches("abc".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                " BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD "));
        assertFalse(VoiceStreamClient.sha256Matches("abc".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "0000000000000000000000000000000000000000000000000000000000000000"));
        assertFalse(VoiceStreamClient.sha256Matches(null, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    }

    @Test
    public void interruptStateMachine() {
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(true, true, VoiceAlertPolicy.MODE_NORMAL, false));
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(false, false, VoiceAlertPolicy.MODE_NORMAL, false));
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(false, true, VoiceAlertPolicy.MODE_IN_CALL, false));
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(false, true, VoiceAlertPolicy.MODE_IN_COMMUNICATION, false));
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(false, true, VoiceAlertPolicy.MODE_RINGTONE, false));
        assertTrue(VoiceStreamClient.shouldAbortForInterrupt(false, true, VoiceAlertPolicy.MODE_NORMAL, true));
        assertFalse(VoiceStreamClient.shouldAbortForInterrupt(false, true, VoiceAlertPolicy.MODE_NORMAL, false));
    }
}
