package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;

/** Immutable source metadata. Unknown fields survive canonical round trips. */
public final class AudioChunk {
    public final String sourceDeviceId, recordingId, format, clockId, timeBasis, capturedAt;
    public final long sequence, startFrame;
    public final int sampleRate;
    public final List<String> channelIds;
    private final String json;
    private AudioChunk(JSONObject input) throws Exception {
        if (!"tina-audio/1".equals(input.opt("protocol"))) throw new IllegalArgumentException("AUDIO_PROTOCOL_INVALID");
        sourceDeviceId = text(input, "source_device_id", 256);
        recordingId = text(input, "recording_id", 256);
        identifier(sourceDeviceId); identifier(recordingId);
        sequence = integer(input, "sequence"); startFrame = integer(input, "start_frame");
        long rate = integer(input, "sample_rate_hz");
        if (rate < 8000 || rate > 192000) throw new IllegalArgumentException("AUDIO_RATE_INVALID");
        sampleRate = (int) rate;
        format = text(input, "format", 32);
        if (!"pcm_s16le".equals(format) && !"wav_pcm_s16le".equals(format)) throw new IllegalArgumentException("AUDIO_FORMAT_INVALID");
        JSONArray channels = input.getJSONArray("channel_ids");
        if (channels.length() < 1 || channels.length() > 4) throw new IllegalArgumentException("AUDIO_CHANNELS_INVALID");
        ArrayList<String> ids = new ArrayList<>();
        for (int i = 0; i < channels.length(); i++) {
            Object value = channels.get(i);
            if (!(value instanceof String) || ((String) value).trim().isEmpty() || ((String) value).length() > 128 || ids.contains(value)) {
                throw new IllegalArgumentException("AUDIO_CHANNELS_INVALID");
            }
            ids.add((String) value);
        }
        channelIds = Collections.unmodifiableList(ids);
        clockId = input.opt("clock_id") instanceof String && ((String) input.opt("clock_id")).trim().isEmpty()
                ? null : optionalText(input, "clock_id", 256);
        capturedAt = optionalText(input, "captured_at", 128);
        Object basis = input.opt("time_basis");
        timeBasis = basis == null ? "unknown" : text(input, "time_basis", 32);
        if (!"unknown".equals(timeBasis) && !"device_utc".equals(timeBasis) && !"phone_estimate".equals(timeBasis) && !"user_supplied".equals(timeBasis)) {
            throw new IllegalArgumentException("AUDIO_TIME_BASIS_INVALID");
        }
        if ("unknown".equals(timeBasis) != (capturedAt == null)) throw new IllegalArgumentException("AUDIO_CAPTURE_TIME_INCONSISTENT");
        if (capturedAt != null) Instant.parse(capturedAt);
        JSONObject copy = new JSONObject(input.toString());
        copy.put("time_basis", timeBasis).put("clock_id", clockId == null ? JSONObject.NULL : clockId)
                .put("captured_at", capturedAt == null ? JSONObject.NULL : capturedAt);
        json = canonical(copy);
        if (json.getBytes(StandardCharsets.UTF_8).length > 65536) throw new IllegalArgumentException("AUDIO_METADATA_TOO_LARGE");
    }
    public static AudioChunk parse(JSONObject input) {
        try { return new AudioChunk(input); }
        catch (IllegalArgumentException error) { throw error; }
        catch (Exception invalid) { throw new IllegalArgumentException("AUDIO_METADATA_INVALID", invalid); }
    }
    public JSONObject toJson() {
        try { return new JSONObject(json); } catch (Exception impossible) { throw new AssertionError(impossible); }
    }
    String canonicalJson() { return json; }
    public String key() {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] source = sourceDeviceId.getBytes(StandardCharsets.UTF_8), recording = recordingId.getBytes(StandardCharsets.UTF_8);
            digest.update(ByteBuffer.allocate(4).putInt(source.length).array()); digest.update(source);
            digest.update(ByteBuffer.allocate(4).putInt(recording.length).array()); digest.update(recording);
            return hex(digest.digest(ByteBuffer.allocate(8).putLong(sequence).array()));
        }
        catch (Exception impossible) { throw new AssertionError(impossible); }
    }
    static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder(bytes.length * 2);
        for (byte item : bytes) value.append(Character.forDigit((item & 255) >>> 4, 16)).append(Character.forDigit(item & 15, 16));
        return value.toString();
    }
    private static String text(JSONObject input, String name, int max) throws Exception {
        Object value = input.get(name);
        if (!(value instanceof String) || ((String) value).trim().isEmpty() || ((String) value).length() > max) throw new IllegalArgumentException("AUDIO_" + name.toUpperCase(java.util.Locale.ROOT) + "_INVALID");
        return (String) value;
    }
    private static String optionalText(JSONObject input, String name, int max) throws Exception {
        return !input.has(name) || input.isNull(name) ? null : text(input, name, max);
    }
    private static void identifier(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (Character.isISOControl(c)) throw new IllegalArgumentException("AUDIO_ID_CHARACTER_INVALID");
            if (Character.isHighSurrogate(c)) {
                if (++i >= value.length() || !Character.isLowSurrogate(value.charAt(i))) throw new IllegalArgumentException("AUDIO_ID_CHARACTER_INVALID");
            } else if (Character.isLowSurrogate(c)) throw new IllegalArgumentException("AUDIO_ID_CHARACTER_INVALID");
        }
    }
    private static long integer(JSONObject input, String name) throws Exception {
        Object value = input.get(name);
        if (!(value instanceof Integer) && !(value instanceof Long)) throw new IllegalArgumentException("AUDIO_INTEGER_INVALID");
        long number = ((Number) value).longValue();
        if (number < 0 || number > 9_007_199_254_740_991L) throw new IllegalArgumentException("AUDIO_INTEGER_OUTSIDE_JSON_SAFE_RANGE");
        return number;
    }
    private static String canonical(Object value) throws Exception {
        if (value == null || value == JSONObject.NULL) return "null";
        if (value instanceof JSONObject) {
            JSONObject object = (JSONObject) value; ArrayList<String> keys = new ArrayList<>();
            Iterator<String> iterator = object.keys(); while (iterator.hasNext()) keys.add(iterator.next()); Collections.sort(keys);
            StringBuilder text = new StringBuilder("{");
            for (String key : keys) { if (text.length() > 1) text.append(','); text.append(JSONObject.quote(key)).append(':').append(canonical(object.get(key))); }
            return text.append('}').toString();
        }
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value; StringBuilder text = new StringBuilder("[");
            for (int i = 0; i < array.length(); i++) { if (i > 0) text.append(','); text.append(canonical(array.get(i))); }
            return text.append(']').toString();
        }
        if (value instanceof String) return JSONObject.quote((String) value);
        if (value instanceof Number) return JSONObject.numberToString((Number) value);
        if (value instanceof Boolean) return value.toString();
        throw new IllegalArgumentException("AUDIO_METADATA_VALUE_INVALID");
    }
}
