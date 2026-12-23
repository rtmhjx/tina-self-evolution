package net.tina.mobile;

import java.util.ArrayDeque;

/** Limits automatic WebView rebuilds using monotonic renderer-loss timestamps. */
final class PetRendererRecoveryPolicy {
    static final long WINDOW_MS = 60_000L;
    static final int MAX_RECOVERIES_IN_WINDOW = 3;

    private static final long[] BACKOFF_DELAYS_MS = {500L, 1_500L, 3_000L};

    private final ArrayDeque<Long> recoveryTimestamps = new ArrayDeque<>(MAX_RECOVERIES_IN_WINDOW);

    long nextRecoveryDelayMs(long elapsedRealtimeMs) {
        while (!recoveryTimestamps.isEmpty()
                && elapsedRealtimeMs - recoveryTimestamps.peekFirst() >= WINDOW_MS) {
            recoveryTimestamps.removeFirst();
        }

        int attemptIndex = recoveryTimestamps.size();
        if (attemptIndex >= MAX_RECOVERIES_IN_WINDOW) {
            return -1L;
        }
        recoveryTimestamps.addLast(elapsedRealtimeMs);
        return BACKOFF_DELAYS_MS[attemptIndex];
    }

    void reset() {
        recoveryTimestamps.clear();
    }
}
