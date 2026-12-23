package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

/** Pure JVM-testable policy helpers for v79 voice alerts, vibration presets, and call/mute gating. */
final class VoiceAlertPolicy {
    // Mirrors android.media.AudioManager constants so unit tests run on plain JVM.
    static final int MODE_NORMAL = 0;
    static final int MODE_RINGTONE = 1;
    static final int MODE_IN_CALL = 2;
    static final int MODE_IN_COMMUNICATION = 3;
    static final int MODE_CALL_SCREENING = 4;
    // Mirrors android.media.AudioManager audio focus change constants for plain JVM unit tests.
    static final int AUDIOFOCUS_LOSS = -1;
    static final int AUDIOFOCUS_LOSS_TRANSIENT = -2;
    static final int AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK = -3;
    // Mirrors android.media.AudioDeviceInfo constants so unit tests run on plain JVM.
    static final int TYPE_BLUETOOTH_SCO = 7;
    static final int TYPE_BLUETOOTH_A2DP = 8;
    static final int TYPE_HEARING_AID = 23;
    static final int TYPE_BLE_HEADSET = 26;
    static final int TYPE_BLE_SPEAKER = 27;
    static final int TYPE_BLE_BROADCAST = 30;
    static final int MAX_PATTERN_SEGMENTS = 10;
    static final long MAX_SEGMENT_MS = 1500L;
    static final long MAX_TOTAL_VIBRATE_MS = 4000L;
    static final String VOICE_PROFILE_TINA = "tina";
    static final String VOICE_PROFILE_MYSELF = "myself";

    private VoiceAlertPolicy() {}

    static boolean isCallOrVoiceActive(int audioMode) {
        return audioMode == MODE_IN_CALL
                || audioMode == MODE_IN_COMMUNICATION
                || audioMode == MODE_RINGTONE
                || audioMode == MODE_CALL_SCREENING;
    }

    static String audioModeName(int audioMode) {
        switch (audioMode) {
            case MODE_NORMAL:
                return "normal";
            case MODE_RINGTONE:
                return "ringtone";
            case MODE_IN_CALL:
                return "in_call";
            case MODE_IN_COMMUNICATION:
                return "in_communication";
            case MODE_CALL_SCREENING:
                return "call_screening";
            default:
                return "unknown";
        }
    }

    static boolean shouldStopAudioOnFocusChange(int focusChange, int audioMode) {
        if (isCallOrVoiceActive(audioMode)) {
            return true;
        }
        return focusChange == AUDIOFOCUS_LOSS || focusChange == AUDIOFOCUS_LOSS_TRANSIENT;
    }

    static boolean isBluetoothAudioDeviceType(int deviceType) {
        return deviceType == TYPE_BLUETOOTH_A2DP
                || deviceType == TYPE_BLUETOOTH_SCO
                || deviceType == TYPE_HEARING_AID
                || deviceType == TYPE_BLE_HEADSET
                || deviceType == TYPE_BLE_SPEAKER
                || deviceType == TYPE_BLE_BROADCAST;
    }

    static float clampRateOrPitch(double raw, float fallback) {
        if (Double.isNaN(raw) || Double.isInfinite(raw) || raw <= 0.0) return fallback;
        float value = (float) raw;
        if (value < 0.5f) return 0.5f;
        if (value > 2.0f) return 2.0f;
        return value;
    }
    static float clampPlaybackSpeed(double raw, float fallback) {
        if (Double.isNaN(raw) || Double.isInfinite(raw) || raw <= 0.0) return fallback;
        float value = (float) raw;
        if (value < 0.5f) return 0.5f;
        if (value > 2.0f) return 2.0f;
        return value;
    }

    static long[] clampVibratePattern(long[] input) {
        if (input == null || input.length == 0) return null;
        int count = Math.min(input.length, MAX_PATTERN_SEGMENTS);
        long[] raw = new long[count];
        int used = 0;
        long total = 0L;
        for (int i = 0; i < count; i++) {
            long seg = input[i];
            if (seg < 0L) seg = 0L;
            if (seg > MAX_SEGMENT_MS) seg = MAX_SEGMENT_MS;
            if (total + seg > MAX_TOTAL_VIBRATE_MS) {
                seg = Math.max(0L, MAX_TOTAL_VIBRATE_MS - total);
            }
            raw[used++] = seg;
            total += seg;
            if (total >= MAX_TOTAL_VIBRATE_MS) break;
        }
        if (used == 0 || total <= 0L) return null;
        if (used == 1) return new long[]{0L, raw[0]};
        long[] trimmed = new long[used];
        System.arraycopy(raw, 0, trimmed, 0, used);
        return trimmed;
    }

    static long[] parseVibratePreset(String rawPreset) {
        if (rawPreset == null) return null;
        String preset = rawPreset.trim().toLowerCase(java.util.Locale.ROOT);
        if (preset.isEmpty() || "none".equals(preset) || "off".equals(preset) || "false".equals(preset)) {
            return null;
        }
        switch (preset) {
            case "gentle":
                return new long[]{0L, 120L};
            case "strong":
            case "true":
                return new long[]{0L, 220L, 90L, 260L};
            case "urgent":
                return new long[]{0L, 300L, 100L, 300L, 100L, 350L};
            case "double":
                return new long[]{0L, 160L, 80L, 160L};
            default:
                return null;
        }
    }

    static long[] parseVibratePattern(JSONObject request) {
        if (request == null) return null;
        JSONArray custom = request.optJSONArray("vibrate_pattern");
        if (custom != null && custom.length() > 0) {
            int count = Math.min(custom.length(), MAX_PATTERN_SEGMENTS);
            long[] values = new long[count];
            for (int i = 0; i < count; i++) {
                values[i] = custom.optLong(i, -1L);
            }
            return clampVibratePattern(values);
        }
        Object rawVibrate = request.opt("vibrate");
        if (rawVibrate instanceof Boolean) {
            return ((Boolean) rawVibrate) ? new long[]{0L, 220L, 90L, 260L} : null;
        }
        return parseVibratePreset(request.optString("vibrate", ""));
    }

    static final class GateDecision {
        final boolean allowSpeak;
        final boolean allowVibrate;
        final String rejectReason;

        GateDecision(boolean allowSpeak, boolean allowVibrate, String rejectReason) {
            this.allowSpeak = allowSpeak;
            this.allowVibrate = allowVibrate;
            this.rejectReason = rejectReason;
        }
    }

    static GateDecision evaluateSpeakGate(
            boolean userMuted,
            int audioMode,
            boolean bypassMute,
            boolean vibrateWhenMuted,
            boolean respectCall,
            boolean vibrateInCall) {
        if (userMuted && !bypassMute) {
            return new GateDecision(false, vibrateWhenMuted, "user_muted");
        }
        if (respectCall && isCallOrVoiceActive(audioMode)) {
            return new GateDecision(false, vibrateInCall, "in_call");
        }
        return new GateDecision(true, true, null);
    }

    static GateDecision evaluateSpeakGate(boolean userMuted, int audioMode, JSONObject request) {
        boolean bypassMute = request != null && request.optBoolean("bypass_mute", false);
        boolean vibrateWhenMuted = request != null && request.optBoolean("vibrate_when_muted", false);
        boolean respectCall = request == null || request.optBoolean("respect_call", true);
        boolean vibrateInCall = request != null && request.optBoolean("vibrate_in_call", false);
        return evaluateSpeakGate(userMuted, audioMode, bypassMute, vibrateWhenMuted, respectCall, vibrateInCall);
    }

    static GateDecision evaluateAutoPlayGate(boolean userMuted, int audioMode, boolean bluetoothAudioConnected) {
        return evaluateAutoPlayGate(userMuted, audioMode, bluetoothAudioConnected, false);
    }

    static GateDecision evaluateAutoPlayGate(
            boolean userMuted, int audioMode, boolean bluetoothAudioConnected, boolean allowSpeaker) {
        if (userMuted) {
            return new GateDecision(false, false, "user_muted");
        }
        if (isCallOrVoiceActive(audioMode)) {
            return new GateDecision(false, false, "in_call");
        }
        if (!allowSpeaker && !bluetoothAudioConnected) {
            return new GateDecision(false, false, "no_bluetooth_audio");
        }
        return new GateDecision(true, false, null);
    }

    static GateDecision evaluateMediaPlayGate(
            boolean userMuted,
            int audioMode,
            boolean bluetoothAudioConnected,
            boolean allowSpeaker,
            boolean bypassMute,
            boolean vibrateWhenMuted,
            boolean respectCall,
            boolean vibrateInCall) {
        GateDecision base = evaluateSpeakGate(userMuted, audioMode, bypassMute, vibrateWhenMuted, respectCall, vibrateInCall);
        if (!base.allowSpeak) {
            return base;
        }
        if (!allowSpeaker && !bluetoothAudioConnected) {
            return new GateDecision(false, true, "no_bluetooth_audio");
        }
        return base;
    }

    static GateDecision evaluateMediaPlayGate(boolean userMuted, int audioMode, boolean bluetoothAudioConnected, JSONObject request) {
        GateDecision base = evaluateSpeakGate(userMuted, audioMode, request);
        if (!base.allowSpeak) {
            return base;
        }
        boolean allowSpeaker = request != null && request.optBoolean("allow_speaker", false);
        if (!allowSpeaker && !bluetoothAudioConnected) {
            return new GateDecision(false, true, "no_bluetooth_audio");
        }
        return base;
    }
    static GateDecision evaluateVibrateOnlyGate(boolean userMuted, int audioMode, JSONObject request) {
        boolean bypassMute = request != null && request.optBoolean("bypass_mute", false);
        boolean vibrateWhenMuted = request != null && request.optBoolean("vibrate_when_muted", false);
        if (userMuted && !bypassMute && !vibrateWhenMuted) {
            return new GateDecision(false, false, "user_muted");
        }
        return new GateDecision(false, true, null);
    }

    static final class VoiceToggleOutcome {
        final boolean nextMuted;
        final boolean shouldStopSpeaking;
        final boolean shouldSyncCapabilities;
        final String toastMessage;

        VoiceToggleOutcome(boolean nextMuted, boolean shouldStopSpeaking, boolean shouldSyncCapabilities, String toastMessage) {
            this.nextMuted = nextMuted;
            this.shouldStopSpeaking = shouldStopSpeaking;
            this.shouldSyncCapabilities = shouldSyncCapabilities;
            this.toastMessage = toastMessage;
        }
    }

    static VoiceToggleOutcome computeVoiceToggleOutcome(boolean currentlyMuted) {
        if (!currentlyMuted) {
            return new VoiceToggleOutcome(true, true, true, "已停止并关闭发声");
        }
        return new VoiceToggleOutcome(false, false, true, "已开启发声（无蓝牙也可外放）");
    }

    static String normalizeVoiceProfile(String raw) {
        if (raw == null) return VOICE_PROFILE_TINA;
        String clean = raw.trim().toLowerCase(java.util.Locale.ROOT);
        if ("myself".equals(clean)
                || "brother".equals(clean)
                || "brother_calm_a".equals(clean)
                || "comrade".equals(clean)) {
            return VOICE_PROFILE_MYSELF;
        }
        return VOICE_PROFILE_TINA;
    }

    static String nextVoiceProfile(String current) {
        return VOICE_PROFILE_MYSELF.equals(normalizeVoiceProfile(current))
                ? VOICE_PROFILE_TINA
                : VOICE_PROFILE_MYSELF;
    }

    static String voiceProfileLabel(String profile) {
        return VOICE_PROFILE_MYSELF.equals(normalizeVoiceProfile(profile))
                ? "🎙️ Myself"
                : "🎙️ Tina";
    }

    static String voiceProfileToast(String profile) {
        return VOICE_PROFILE_MYSELF.equals(normalizeVoiceProfile(profile))
                ? "已切换声线：Myself（本人常态版）"
                : "已切换声线：Tina";
    }

    static boolean shouldAutoMuteOnBluetoothDisconnect(boolean currentlyMuted) {
        return !currentlyMuted;
    }

    static boolean isVoiceEnabledForCapabilities(boolean muted) {
        return !muted;
    }

    static boolean canAutoPlayWithCapabilities(boolean muted, boolean bluetoothConnected) {
        return canAutoPlayWithCapabilities(muted, bluetoothConnected, false, false);
    }

    static boolean canAutoPlayWithCapabilities(boolean muted, boolean bluetoothConnected, boolean inCall) {
        return canAutoPlayWithCapabilities(muted, bluetoothConnected, inCall, false);
    }

    static boolean canAutoPlayWithCapabilities(
            boolean muted, boolean bluetoothConnected, boolean inCall, boolean allowSpeaker) {
        return !muted && !inCall && (bluetoothConnected || allowSpeaker);
    }
}
