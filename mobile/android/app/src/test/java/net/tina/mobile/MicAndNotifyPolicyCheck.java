package net.tina.mobile;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** Pure JVM unit tests for v88 silent recording detection and high-priority notification policy. */
public final class MicAndNotifyPolicyCheck {

    @Test
    public void silentRecordingCoversShortNormalAndZeroAmplitude() {
        // Short recordings (< 1000ms) must not be flagged as silent by this gate.
        assertFalse(MicAndNotifyPolicy.isSilentRecording(0L, 0));
        assertFalse(MicAndNotifyPolicy.isSilentRecording(550L, 0));
        assertFalse(MicAndNotifyPolicy.isSilentRecording(999L, 1));

        // >= 1000ms with peak <= 1 (digital zero / -91dB noise floor) must be flagged silent.
        assertTrue(MicAndNotifyPolicy.isSilentRecording(1000L, 0));
        assertTrue(MicAndNotifyPolicy.isSilentRecording(1000L, 1));
        assertTrue(MicAndNotifyPolicy.isSilentRecording(2500L, 0));
        assertTrue(MicAndNotifyPolicy.isSilentRecording(60_000L, -1));

        // Normal low or loud speech (>= 1000ms, peak >= 2) must pass.
        assertFalse(MicAndNotifyPolicy.isSilentRecording(1000L, 2));
        assertFalse(MicAndNotifyPolicy.isSilentRecording(1500L, 120));
        assertFalse(MicAndNotifyPolicy.isSilentRecording(3000L, 18_500));
    }

    @Test
    public void messageAlertDebounceSuppressesBurstAndReAlertsAfterWindow() {
        // First alert always fires.
        assertTrue(MicAndNotifyPolicy.shouldAlertMessage(0L, 500L));
        assertTrue(MicAndNotifyPolicy.shouldAlertMessage(-1L, 100L));

        // Within 1000ms burst window -> suppress duplicate alert.
        assertFalse(MicAndNotifyPolicy.shouldAlertMessage(1000L, 1000L));
        assertFalse(MicAndNotifyPolicy.shouldAlertMessage(1000L, 1500L));
        assertFalse(MicAndNotifyPolicy.shouldAlertMessage(1000L, 2000L));

        // After 1000ms -> re-alert for new message.
        assertTrue(MicAndNotifyPolicy.shouldAlertMessage(1000L, 2001L));
        assertTrue(MicAndNotifyPolicy.shouldAlertMessage(1000L, 5000L));

        // Clock reset/wrap safeguard.
        assertTrue(MicAndNotifyPolicy.shouldAlertMessage(5000L, 100L));
    }

    @Test
    public void notificationChannelConstantsAndStatusFormatting() {
        assertEquals("tina_updates_v2", MicAndNotifyPolicy.MESSAGE_CHANNEL_V2);
        assertEquals(1000L, MicAndNotifyPolicy.SILENT_MIN_ELAPSED_MS);
        assertEquals(1, MicAndNotifyPolicy.SILENT_MAX_PEAK_AMPLITUDE);
        assertEquals(1000L, MicAndNotifyPolicy.MESSAGE_ALERT_DEBOUNCE_MS);
        assertEquals(4, MicAndNotifyPolicy.IMPORTANCE_HIGH);
        assertTrue(MicAndNotifyPolicy.SILENT_RECORDING_MESSAGE.contains("未检测到声音"));

        assertTrue(MicAndNotifyPolicy.formatChannelImportanceStatus(4, false).contains("总通知已关闭"));
        assertTrue(MicAndNotifyPolicy.formatChannelImportanceStatus(-1, true).contains("尚未创建"));
        assertTrue(MicAndNotifyPolicy.formatChannelImportanceStatus(0, true).contains("已被系统屏蔽"));
        assertTrue(MicAndNotifyPolicy.formatChannelImportanceStatus(3, true).contains("降级"));
        assertTrue(MicAndNotifyPolicy.formatChannelImportanceStatus(4, true).contains("高优先级横幅"));
    }
}
