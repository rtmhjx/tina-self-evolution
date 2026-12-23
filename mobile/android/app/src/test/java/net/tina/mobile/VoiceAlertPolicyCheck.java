package net.tina.mobile;

import org.junit.Test;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Pure JVM unit tests for v79 voice alert vibration, call-mode, and mute policies. */
public final class VoiceAlertPolicyCheck {

    @Test
    public void presetsParseCorrectly() {
        assertArrayEquals(new long[]{0L, 120L}, VoiceAlertPolicy.parseVibratePreset("gentle"));
        assertArrayEquals(new long[]{0L, 220L, 90L, 260L}, VoiceAlertPolicy.parseVibratePreset("strong"));
        assertArrayEquals(new long[]{0L, 300L, 100L, 300L, 100L, 350L}, VoiceAlertPolicy.parseVibratePreset("urgent"));
        assertArrayEquals(new long[]{0L, 160L, 80L, 160L}, VoiceAlertPolicy.parseVibratePreset("double"));
        assertNull(VoiceAlertPolicy.parseVibratePreset("none"));
        assertNull(VoiceAlertPolicy.parseVibratePreset("invalid_preset"));
        assertNull(VoiceAlertPolicy.parseVibratePreset(""));
        assertNull(VoiceAlertPolicy.parseVibratePreset(null));
    }

    @Test
    public void customPatternClampsSegmentsAndTotalDuration() {
        long[] parsed = VoiceAlertPolicy.clampVibratePattern(new long[]{-50, 2500, 2000, 2000, 2000});
        // Segment 0 clamped to 0, seg 1 -> 1500, seg 2 -> 1500, seg 3 -> 1000 (total cap 4000ms)
        assertArrayEquals(new long[]{0L, 1500L, 1500L, 1000L}, parsed);

        assertArrayEquals(new long[]{0L, 300L}, VoiceAlertPolicy.clampVibratePattern(new long[]{300}));
        assertNull(VoiceAlertPolicy.clampVibratePattern(new long[]{0, -10}));
        assertNull(VoiceAlertPolicy.clampVibratePattern(new long[0]));
    }

    @Test
    public void callModeDetectionWorks() {
        assertTrue(VoiceAlertPolicy.isCallOrVoiceActive(VoiceAlertPolicy.MODE_IN_CALL));
        assertTrue(VoiceAlertPolicy.isCallOrVoiceActive(VoiceAlertPolicy.MODE_IN_COMMUNICATION));
        assertTrue(VoiceAlertPolicy.isCallOrVoiceActive(VoiceAlertPolicy.MODE_RINGTONE));
        assertTrue(VoiceAlertPolicy.isCallOrVoiceActive(VoiceAlertPolicy.MODE_CALL_SCREENING));
        assertFalse(VoiceAlertPolicy.isCallOrVoiceActive(VoiceAlertPolicy.MODE_NORMAL));
    }

    @Test
    public void muteAndCallGatesBehaveSafely() {
        // Muted by user -> reject speech and vibration by default
        VoiceAlertPolicy.GateDecision mutedDefault = VoiceAlertPolicy.evaluateSpeakGate(true, VoiceAlertPolicy.MODE_NORMAL, false, false, true, false);
        assertFalse(mutedDefault.allowSpeak);
        assertFalse(mutedDefault.allowVibrate);
        assertEquals("user_muted", mutedDefault.rejectReason);

        // Muted + vibrate_when_muted=true -> still no speech, vibration allowed
        VoiceAlertPolicy.GateDecision mutedVib = VoiceAlertPolicy.evaluateSpeakGate(true, VoiceAlertPolicy.MODE_NORMAL, false, true, true, false);
        assertFalse(mutedVib.allowSpeak);
        assertTrue(mutedVib.allowVibrate);
        assertEquals("user_muted", mutedVib.rejectReason);

        // Muted + bypass_mute=true -> allowed when not in call
        VoiceAlertPolicy.GateDecision bypassed = VoiceAlertPolicy.evaluateSpeakGate(true, VoiceAlertPolicy.MODE_NORMAL, true, false, true, false);
        assertTrue(bypassed.allowSpeak);
        assertTrue(bypassed.allowVibrate);
        assertNull(bypassed.rejectReason);

        // In call -> reject speech, no vibration unless vibrate_in_call=true
        VoiceAlertPolicy.GateDecision inCall = VoiceAlertPolicy.evaluateSpeakGate(false, VoiceAlertPolicy.MODE_IN_COMMUNICATION, false, false, true, false);
        assertFalse(inCall.allowSpeak);
        assertFalse(inCall.allowVibrate);
        assertEquals("in_call", inCall.rejectReason);

        VoiceAlertPolicy.GateDecision inCallVib = VoiceAlertPolicy.evaluateSpeakGate(false, VoiceAlertPolicy.MODE_IN_CALL, false, false, true, true);
        assertFalse(inCallVib.allowSpeak);
        assertTrue(inCallVib.allowVibrate);
        assertEquals("in_call", inCallVib.rejectReason);

        // Normal mode, not muted -> full allow
        VoiceAlertPolicy.GateDecision normal = VoiceAlertPolicy.evaluateSpeakGate(false, VoiceAlertPolicy.MODE_NORMAL, false, false, true, false);
        assertTrue(normal.allowSpeak);
        assertTrue(normal.allowVibrate);
        assertNull(normal.rejectReason);
    }

    @Test
    public void speechRateAndPitchClampProperly() {
        assertEquals(0.5f, VoiceAlertPolicy.clampRateOrPitch(0.1, 1.05f), 0.0001f);
        assertEquals(2.0f, VoiceAlertPolicy.clampRateOrPitch(5.0, 1.05f), 0.0001f);
        assertEquals(1.2f, VoiceAlertPolicy.clampRateOrPitch(1.2, 1.05f), 0.0001f);
        assertEquals(1.05f, VoiceAlertPolicy.clampRateOrPitch(Double.NaN, 1.05f), 0.0001f);
    }

    @Test
    public void bluetoothAudioDeviceTypesAndAutoPlayGateWork() {
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_BLUETOOTH_A2DP));
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_BLUETOOTH_SCO));
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_HEARING_AID));
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_BLE_HEADSET));
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_BLE_SPEAKER));
        assertTrue(VoiceAlertPolicy.isBluetoothAudioDeviceType(VoiceAlertPolicy.TYPE_BLE_BROADCAST));
        // Speaker (2) and wired headset (3) must not match bluetooth audio output
        assertFalse(VoiceAlertPolicy.isBluetoothAudioDeviceType(2));
        assertFalse(VoiceAlertPolicy.isBluetoothAudioDeviceType(3));

        VoiceAlertPolicy.GateDecision muted = VoiceAlertPolicy.evaluateAutoPlayGate(true, VoiceAlertPolicy.MODE_NORMAL, true);
        assertFalse(muted.allowSpeak);
        assertEquals("user_muted", muted.rejectReason);

        VoiceAlertPolicy.GateDecision inCall = VoiceAlertPolicy.evaluateAutoPlayGate(false, VoiceAlertPolicy.MODE_IN_CALL, true);
        assertFalse(inCall.allowSpeak);
        assertEquals("in_call", inCall.rejectReason);

        VoiceAlertPolicy.GateDecision noBt = VoiceAlertPolicy.evaluateAutoPlayGate(false, VoiceAlertPolicy.MODE_NORMAL, false);
        assertFalse(noBt.allowSpeak);
        assertEquals("no_bluetooth_audio", noBt.rejectReason);

        VoiceAlertPolicy.GateDecision ok = VoiceAlertPolicy.evaluateAutoPlayGate(false, VoiceAlertPolicy.MODE_NORMAL, true);
        assertTrue(ok.allowSpeak);
        assertNull(ok.rejectReason);
    }

    @Test
    public void mediaPlayGateRequiresBluetoothUnlessAllowSpeaker() {
        VoiceAlertPolicy.GateDecision noBt = VoiceAlertPolicy.evaluateMediaPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, false, false, false, false, true, false);
        assertFalse(noBt.allowSpeak);
        assertTrue(noBt.allowVibrate);
        assertEquals("no_bluetooth_audio", noBt.rejectReason);

        VoiceAlertPolicy.GateDecision speakerAllowed = VoiceAlertPolicy.evaluateMediaPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, false, true, false, false, true, false);
        assertTrue(speakerAllowed.allowSpeak);
        assertNull(speakerAllowed.rejectReason);

        VoiceAlertPolicy.GateDecision btOk = VoiceAlertPolicy.evaluateMediaPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, true, false, false, false, true, false);
        assertTrue(btOk.allowSpeak);
        assertNull(btOk.rejectReason);
    }

    @Test
    public void voiceToggleStateMachineAndCapabilityFlagsWork() {
        VoiceAlertPolicy.VoiceToggleOutcome muteNow = VoiceAlertPolicy.computeVoiceToggleOutcome(false);
        assertTrue(muteNow.nextMuted);
        assertTrue(muteNow.shouldStopSpeaking);
        assertTrue(muteNow.shouldSyncCapabilities);
        assertEquals("已停止并关闭发声", muteNow.toastMessage);

        VoiceAlertPolicy.VoiceToggleOutcome unmuteNow = VoiceAlertPolicy.computeVoiceToggleOutcome(true);
        assertFalse(unmuteNow.nextMuted);
        assertFalse(unmuteNow.shouldStopSpeaking);
        assertTrue(unmuteNow.shouldSyncCapabilities);
        assertEquals("已开启发声（无蓝牙也可外放）", unmuteNow.toastMessage);

        assertTrue(VoiceAlertPolicy.isVoiceEnabledForCapabilities(false));
        assertFalse(VoiceAlertPolicy.isVoiceEnabledForCapabilities(true));
        assertTrue(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, false));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(true, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(true, false));
        assertTrue(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, true, false));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, true, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(true, true, false));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, false, false));
    }

    @Test
    public void audioModeNameAndFocusStopPolicyWork() {
        assertEquals("normal", VoiceAlertPolicy.audioModeName(VoiceAlertPolicy.MODE_NORMAL));
        assertEquals("ringtone", VoiceAlertPolicy.audioModeName(VoiceAlertPolicy.MODE_RINGTONE));
        assertEquals("in_call", VoiceAlertPolicy.audioModeName(VoiceAlertPolicy.MODE_IN_CALL));
        assertEquals("in_communication", VoiceAlertPolicy.audioModeName(VoiceAlertPolicy.MODE_IN_COMMUNICATION));
        assertEquals("call_screening", VoiceAlertPolicy.audioModeName(VoiceAlertPolicy.MODE_CALL_SCREENING));
        assertEquals("unknown", VoiceAlertPolicy.audioModeName(99));

        // Call/voice active mode always forces stop regardless of focus change
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(
                VoiceAlertPolicy.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, VoiceAlertPolicy.MODE_IN_CALL));
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(0, VoiceAlertPolicy.MODE_IN_COMMUNICATION));
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(0, VoiceAlertPolicy.MODE_RINGTONE));
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(0, VoiceAlertPolicy.MODE_CALL_SCREENING));

        // Normal mode: stop on LOSS (-1) and LOSS_TRANSIENT (-2), keep smooth on CAN_DUCK (-3) or GAIN (1)
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(
                VoiceAlertPolicy.AUDIOFOCUS_LOSS, VoiceAlertPolicy.MODE_NORMAL));
        assertTrue(VoiceAlertPolicy.shouldStopAudioOnFocusChange(
                VoiceAlertPolicy.AUDIOFOCUS_LOSS_TRANSIENT, VoiceAlertPolicy.MODE_NORMAL));
        assertFalse(VoiceAlertPolicy.shouldStopAudioOnFocusChange(
                VoiceAlertPolicy.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, VoiceAlertPolicy.MODE_NORMAL));
        assertFalse(VoiceAlertPolicy.shouldStopAudioOnFocusChange(1, VoiceAlertPolicy.MODE_NORMAL));
    }

    @Test
    public void v86SpeakerAutoPlayAndVoiceProfileHelpersWork() {
        assertEquals("tina", VoiceAlertPolicy.normalizeVoiceProfile(null));
        assertEquals("tina", VoiceAlertPolicy.normalizeVoiceProfile(""));
        assertEquals("tina", VoiceAlertPolicy.normalizeVoiceProfile("lele_part2_clean"));
        assertEquals("myself", VoiceAlertPolicy.normalizeVoiceProfile("myself"));
        assertEquals("myself", VoiceAlertPolicy.normalizeVoiceProfile("Brother"));
        assertEquals("myself", VoiceAlertPolicy.normalizeVoiceProfile("brother_calm_a"));
        assertEquals("myself", VoiceAlertPolicy.normalizeVoiceProfile("comrade"));

        assertEquals("myself", VoiceAlertPolicy.nextVoiceProfile("tina"));
        assertEquals("tina", VoiceAlertPolicy.nextVoiceProfile("myself"));
        assertEquals("🎙️ Tina", VoiceAlertPolicy.voiceProfileLabel("tina"));
        assertEquals("🎙️ Myself", VoiceAlertPolicy.voiceProfileLabel("myself"));
        assertEquals("已切换声线：Tina", VoiceAlertPolicy.voiceProfileToast("tina"));
        assertEquals("已切换声线：Myself（本人常态版）", VoiceAlertPolicy.voiceProfileToast("myself"));

        assertTrue(VoiceAlertPolicy.shouldAutoMuteOnBluetoothDisconnect(false));
        assertFalse(VoiceAlertPolicy.shouldAutoMuteOnBluetoothDisconnect(true));

        VoiceAlertPolicy.GateDecision spkOk = VoiceAlertPolicy.evaluateAutoPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertTrue(spkOk.allowSpeak);
        assertNull(spkOk.rejectReason);

        VoiceAlertPolicy.GateDecision spkCall = VoiceAlertPolicy.evaluateAutoPlayGate(
                false, VoiceAlertPolicy.MODE_IN_CALL, false, true);
        assertFalse(spkCall.allowSpeak);
        assertEquals("in_call", spkCall.rejectReason);

        VoiceAlertPolicy.GateDecision spkMuted = VoiceAlertPolicy.evaluateAutoPlayGate(
                true, VoiceAlertPolicy.MODE_NORMAL, false, true);
        assertFalse(spkMuted.allowSpeak);
        assertEquals("user_muted", spkMuted.rejectReason);

        assertTrue(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, false, false, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, false, true, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(true, false, false, true));
        assertFalse(VoiceAlertPolicy.canAutoPlayWithCapabilities(false, false, false, false));
    }
}
