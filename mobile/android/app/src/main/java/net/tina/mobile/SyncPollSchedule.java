package net.tina.mobile;

/** Pure adaptive polling interval policy shared by SyncClient and host-side JDK checks. */
final class SyncPollSchedule {
    static final long WARM_IDLE_THRESHOLD_MS = 60_000L;
    static final long DEEP_IDLE_THRESHOLD_MS = 300_000L;
    static final long SCREEN_OFF_WAKE_LOCK_MAX_IDLE_MS = 1_800_000L;

    private SyncPollSchedule() {}

    static long computePollIntervalMs(
            boolean screenInteractive,
            boolean publicRelay,
            boolean cloudDock,
            boolean lanActive,
            boolean foreground,
            boolean petVisible,
            long idleMs,
            boolean hasPendingOutbox) {
        return computePollIntervalMs(
                screenInteractive, publicRelay, cloudDock, lanActive,
                foreground, petVisible, idleMs, hasPendingOutbox, false);
    }

    static long computePollIntervalMs(
            boolean screenInteractive,
            boolean publicRelay,
            boolean cloudDock,
            boolean lanActive,
            boolean foreground,
            boolean petVisible,
            long idleMs,
            boolean hasPendingOutbox,
            boolean bluetoothAudioActive) {
        long safeIdleMs = Math.max(0L, idleMs);
        if (!screenInteractive) {
            if (!bluetoothAudioActive) {
                if (publicRelay) return 90_000L;
                return (cloudDock && !lanActive) ? 60_000L : 45_000L;
            }
            if (hasPendingOutbox || safeIdleMs < WARM_IDLE_THRESHOLD_MS) {
                if (publicRelay) return 10_000L;
                return (cloudDock && !lanActive) ? 4_000L : 3_000L;
            }
            if (safeIdleMs < DEEP_IDLE_THRESHOLD_MS) {
                if (publicRelay) return 20_000L;
                return (cloudDock && !lanActive) ? 8_000L : 5_000L;
            }
            if (publicRelay) return 45_000L;
            return (cloudDock && !lanActive) ? 15_000L : 10_000L;
        }

        if (hasPendingOutbox || safeIdleMs < WARM_IDLE_THRESHOLD_MS) {
            if (publicRelay) return foreground ? 10_000L : 30_000L;
            if (cloudDock && !lanActive) return petVisible ? 3_000L : foreground ? 4_000L : 25_000L;
            return petVisible ? 1_500L : foreground ? 2_500L : 12_000L;
        }

        if (safeIdleMs < DEEP_IDLE_THRESHOLD_MS) {
            if (publicRelay) return foreground ? 20_000L : 45_000L;
            if (cloudDock && !lanActive) return foreground ? 8_000L : petVisible ? 10_000L : 30_000L;
            return foreground ? 5_000L : petVisible ? 6_000L : 20_000L;
        }

        if (publicRelay) return foreground ? 30_000L : 60_000L;
        if (cloudDock && !lanActive) return foreground ? 15_000L : petVisible ? 20_000L : 45_000L;
        return foreground ? 10_000L : petVisible ? 15_000L : 30_000L;
    }

    static boolean shouldHoldScreenOffWakeLock(
            boolean screenInteractive,
            boolean bluetoothAudioActive,
            long idleMs) {
        return !screenInteractive && bluetoothAudioActive && Math.max(0L, idleMs) < SCREEN_OFF_WAKE_LOCK_MAX_IDLE_MS;
    }

    /** UI changes need a fresh snapshot even if an older poll is already on
     * the wire. Periodic ticks may join the current poll without a retry. */
    static final class NativeDispatch {
        private boolean running;
        private boolean changed;

        synchronized boolean begin(boolean urgent) {
            if (!running) {
                running = true;
                return true;
            }
            changed |= urgent;
            return false;
        }

        synchronized boolean finish(boolean active) {
            running = active && changed;
            changed = false;
            return running;
        }
    }
}
