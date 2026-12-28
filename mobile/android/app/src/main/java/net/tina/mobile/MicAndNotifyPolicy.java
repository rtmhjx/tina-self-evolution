package net.tina.mobile;

/** Pure JVM-testable policy helpers for v88 silent recording detection and high-priority message alerts. */
final class MicAndNotifyPolicy {
    static final long SILENT_MIN_ELAPSED_MS = 1000L;
    static final int SILENT_MAX_PEAK_AMPLITUDE = 1;
    static final String SILENT_RECORDING_MESSAGE = "未检测到声音，请检查麦克风隐私开关/蓝牙麦/是否被占用";

    static final String MESSAGE_CHANNEL_V2 = "tina_updates_v2";
    static final long MESSAGE_ALERT_DEBOUNCE_MS = 1000L;

    // Mirrors android.app.NotificationManager constants so tests run on plain JVM.
    static final int IMPORTANCE_NONE = 0;
    static final int IMPORTANCE_HIGH = 4;

    private MicAndNotifyPolicy() {}

    /** Returns true when a recording ran long enough (>=1s) yet captured only silence/digital zero noise. */
    static boolean isSilentRecording(long elapsedMs, int peakAmplitude) {
        return elapsedMs >= SILENT_MIN_ELAPSED_MS && peakAmplitude <= SILENT_MAX_PEAK_AMPLITUDE;
    }

    /** Suppresses duplicate ringing/heads-up within a 1000ms burst window; re-alerts after 1000ms. */
    static boolean shouldAlertMessage(long lastAlertElapsedMs, long nowElapsedMs) {
        if (lastAlertElapsedMs <= 0L || nowElapsedMs < lastAlertElapsedMs) {
            return true;
        }
        return (nowElapsedMs - lastAlertElapsedMs) > MESSAGE_ALERT_DEBOUNCE_MS;
    }

    static String formatChannelImportanceStatus(int importance, boolean notificationsEnabled) {
        if (!notificationsEnabled) {
            return "高优消息渠道（" + MESSAGE_CHANNEL_V2 + "）：系统总通知已关闭。";
        }
        if (importance < 0) {
            return "高优消息渠道（" + MESSAGE_CHANNEL_V2 + "）：尚未创建（后台服务启动后自动创建）。";
        }
        if (importance <= IMPORTANCE_NONE) {
            return "高优消息渠道（" + MESSAGE_CHANNEL_V2 + "）：已被系统屏蔽（importance=" + importance + "）。";
        }
        if (importance < IMPORTANCE_HIGH) {
            return "高优消息渠道（" + MESSAGE_CHANNEL_V2 + "）：已被系统降级，可能无横幅提醒（importance=" + importance + "）。";
        }
        return "高优消息渠道（" + MESSAGE_CHANNEL_V2 + "）：已开启高优先级横幅提醒（importance=" + importance + "）。";
    }
}
