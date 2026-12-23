package net.tina.mobile;

/** Distinguishes a deliberate double tap from a continuous series of pet interactions. */
final class PetTapGesture {
    static final long PEEK_QUIET_MS = 700L;
    private static final long NONE = -1L;

    private long lastTapUp = NONE, pendingPeekAt = NONE, burstActivity = NONE;
    private float lastTapX, lastTapY;
    private boolean continuous;

    /** Returns whether this press could complete a double tap. Called on the UI thread. */
    boolean down(boolean pet, boolean peekEnabled, long now, float x, float y, long doubleTapMs, float doubleTapDistance) {
        if (pendingPeekAt != NONE) {
            // Any new pet/control press cancels the pending peek and starts a continuous interaction.
            pendingPeekAt = NONE;
            lastTapUp = NONE;
            continuous = true;
            burstActivity = now;
            return false;
        }
        if (continuous) {
            if (now - burstActivity < PEEK_QUIET_MS) {
                burstActivity = now;
                lastTapUp = NONE;
                return false;
            }
            continuous = false;
            burstActivity = NONE;
        }
        if (!pet || !peekEnabled) {
            lastTapUp = NONE;
            return false;
        }
        return lastTapUp != NONE && now >= lastTapUp && now - lastTapUp <= doubleTapMs
                && Math.hypot(x - lastTapX, y - lastTapY) <= doubleTapDistance;
    }

    /** Returns true when a single delayed peek should be scheduled. */
    boolean up(boolean pet, boolean tap, boolean secondTap, boolean peekEnabled, long now, float x, float y) {
        if (continuous) {
            burstActivity = now;
            lastTapUp = NONE;
            return false;
        }
        if (!pet || !tap || !peekEnabled) {
            lastTapUp = NONE;
            return false;
        }
        if (secondTap) {
            lastTapUp = NONE;
            pendingPeekAt = now + PEEK_QUIET_MS;
            return true;
        }
        lastTapUp = now;
        lastTapX = x;
        lastTapY = y;
        return false;
    }

    /** Consumes the pending peek at most once, only after the quiet interval. */
    boolean consumePeek(long now, boolean peekEnabled) {
        if (pendingPeekAt == NONE || now < pendingPeekAt) return false;
        pendingPeekAt = NONE;
        return peekEnabled;
    }
}
