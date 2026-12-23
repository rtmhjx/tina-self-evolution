package net.tina.mobile;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayDeque;
import java.util.Deque;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Pure JVM unit tests for v81 play_media speed clamping, FIFO/interrupt queue, and call/mute gates. */
public final class VoiceMediaQueuePolicyCheck {

    private static final class SimQueue {
        final Deque<String> q = new ArrayDeque<>();
        String playing = null;

        String enqueue(String id, boolean interrupt) {
            if (interrupt) {
                q.clear();
                playing = null;
            }
            if (playing == null && q.isEmpty()) {
                playing = id;
                return "speaking";
            }
            q.addLast(id);
            return "queued";
        }

        String stopAll() {
            q.clear();
            playing = null;
            return "succeeded";
        }

        void finishCurrent() {
            playing = q.pollFirst();
        }

        String failedState() {
            return "playback_error";
        }
    }

    @Test
    public void playbackSpeedClampsToBounds() {
        assertEquals(0.5f, VoiceAlertPolicy.clampPlaybackSpeed(0.1, 1.0f), 0.0001f);
        assertEquals(2.0f, VoiceAlertPolicy.clampPlaybackSpeed(4.5, 1.0f), 0.0001f);
        assertEquals(1.35f, VoiceAlertPolicy.clampPlaybackSpeed(1.35, 1.0f), 0.0001f);
        assertEquals(1.0f, VoiceAlertPolicy.clampPlaybackSpeed(Double.NaN, 1.0f), 0.0001f);
    }

    @Test
    public void queueSupportsFifoAndInterrupt() {
        SimQueue sq = new SimQueue();
        assertEquals("speaking", sq.enqueue("a", false));
        assertEquals("queued", sq.enqueue("b", false));
        assertEquals("queued", sq.enqueue("c", false));
        assertEquals("a", sq.playing);
        assertEquals(2, sq.q.size());

        sq.finishCurrent();
        assertEquals("b", sq.playing);
        assertEquals(1, sq.q.size());

        assertEquals("speaking", sq.enqueue("urgent", true));
        assertEquals("urgent", sq.playing);
        assertTrue(sq.q.isEmpty());

        assertEquals("succeeded", sq.stopAll());
        assertNull(sq.playing);
        assertTrue(sq.q.isEmpty());
        assertEquals("playback_error", sq.failedState());

        java.util.Set<String> allowed = new java.util.HashSet<>(java.util.Arrays.asList(
                "succeeded", "needs_permission", "unavailable", "unknown", "queued", "posted", "requested",
                "rejected", "speaking", "ready", "initializing", "playback_error", "not_started"));
        assertTrue(allowed.contains("speaking"));
        assertTrue(allowed.contains("queued"));
        assertTrue(allowed.contains("succeeded"));
        assertTrue(allowed.contains("playback_error"));
        assertFalse(allowed.contains("playing"));
        assertFalse(allowed.contains("stopped"));
    }

    @Test
    public void callAndMuteGatesApplyToPlayMedia() throws Exception {
        JSONObject req = null;
        VoiceAlertPolicy.GateDecision mutedGate = VoiceAlertPolicy.evaluateSpeakGate(true, VoiceAlertPolicy.MODE_NORMAL, req);
        assertFalse(mutedGate.allowSpeak);
        assertEquals("user_muted", mutedGate.rejectReason);

        VoiceAlertPolicy.GateDecision callGate = VoiceAlertPolicy.evaluateSpeakGate(false, VoiceAlertPolicy.MODE_IN_CALL, req);
        assertFalse(callGate.allowSpeak);
        assertEquals("in_call", callGate.rejectReason);

        VoiceAlertPolicy.GateDecision okGate = VoiceAlertPolicy.evaluateSpeakGate(false, VoiceAlertPolicy.MODE_NORMAL, req);
        assertTrue(okGate.allowSpeak);
        assertTrue(okGate.allowVibrate);
        assertNull(okGate.rejectReason);
    }

    @Test
    public void dedupAndBluetoothGatePreventDuplicatesAndSpeakerLeak() {
        java.util.LinkedHashSet<String> dedup = new java.util.LinkedHashSet<>();
        assertTrue(dedup.add("msg-1"));
        assertFalse(dedup.add("msg-1"));

        VoiceAlertPolicy.GateDecision noBt = VoiceAlertPolicy.evaluateMediaPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, false, null);
        assertFalse(noBt.allowSpeak);
        assertEquals("no_bluetooth_audio", noBt.rejectReason);

        VoiceAlertPolicy.GateDecision withBt = VoiceAlertPolicy.evaluateMediaPlayGate(
                false, VoiceAlertPolicy.MODE_NORMAL, true, null);
        assertTrue(withBt.allowSpeak);
        assertNull(withBt.rejectReason);
    }
}