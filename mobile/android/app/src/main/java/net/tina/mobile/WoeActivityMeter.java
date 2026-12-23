package net.tina.mobile;

/** Elapsed times for a single observation session, independent of the device wall clock. */
final class WoeActivityMeter {
    private long lastElapsedMs;
    private long idleSinceMs;
    private boolean active;
    private long activeTotal;
    private long unlockTotal;
    private long acknowledgedActive;
    private long acknowledgedUnlocks;

    WoeActivityMeter(long elapsedMs, boolean active) {
        this.lastElapsedMs = elapsedMs;
        this.idleSinceMs = elapsedMs;
        this.active = active;
    }

    void observe(long elapsedMs, boolean activeNow, boolean userPresentBroadcast) {
        long now = Math.max(lastElapsedMs, elapsedMs);
        if (active) {
            activeTotal += now - lastElapsedMs;
            if (!activeNow) idleSinceMs = now;
        }
        if (userPresentBroadcast) unlockTotal++;
        lastElapsedMs = now;
        active = activeNow;
    }

    Reading reading() {
        return new Reading(this);
    }

    void acknowledge(Reading sent) {
        if (sent.owner != this) return;
        acknowledgedActive = Math.max(acknowledgedActive, sent.activeTotal);
        acknowledgedUnlocks = Math.max(acknowledgedUnlocks, sent.unlockTotal);
    }

    static final class Reading {
        private final WoeActivityMeter owner;
        private final long activeTotal;
        private final long unlockTotal;
        final long idleMs;
        final long unlockDelta;
        final long activeDurationMsDelta;

        private Reading(WoeActivityMeter owner) {
            this.owner = owner;
            activeTotal = owner.activeTotal;
            unlockTotal = owner.unlockTotal;
            activeDurationMsDelta = activeTotal - owner.acknowledgedActive;
            unlockDelta = unlockTotal - owner.acknowledgedUnlocks;
            // Android does not expose global last-input time. Measure observed locked/screen-off time.
            idleMs = owner.active ? 0 : owner.lastElapsedMs - owner.idleSinceMs;
        }
    }
}
