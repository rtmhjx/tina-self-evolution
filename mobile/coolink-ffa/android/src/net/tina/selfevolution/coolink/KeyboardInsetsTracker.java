package net.tina.selfevolution.coolink;

/** CooDock (coo-lite), KeyboardInsetsTracker. Tracks IME animation separately from the system's settled visibility snapshot. */
final class KeyboardInsetsTracker {
    static final long ANIMATION_QUIET_MS = 500;
    private boolean animating, visible;
    private int inset;
    private long lastAnimationAt;

    void begin(long now) { animating = true; lastAnimationAt = now; }
    void end() { animating = false; }
    boolean isAnimating() { return animating; }
    boolean visible() { return visible; }
    int inset() { return inset; }
    boolean needsRecheck() { return animating || visible; }

    boolean progress(int bottom, long now) {
        if (!animating) return false;
        lastAnimationAt = now;
        return update(bottom > 0, bottom);
    }
    boolean apply(boolean systemVisible, int bottom) {
        return !animating && update(systemVisible && bottom > 0, bottom);
    }
    boolean recheck(boolean systemVisible, int bottom, long now) {
        if (animating && now - lastAnimationAt < ANIMATION_QUIET_MS) return false;
        // Some Android builds never send an animation-end callback. Once progress
        // has stopped, use the current system snapshot rather than the old inset.
        animating = false;
        return update(systemVisible && bottom > 0, bottom);
    }
    /** Overlap in CSS pixels after any system resize, including a local input panel. */
    int gap(int viewportHeight, int webHeight, int webBottom, int screenBottom, int bar, int panel) {
        if ((!visible && panel == 0) || webHeight <= 0 || viewportHeight <= 0) return 0;
        int top = screenBottom - (panel > 0 ? Math.max(inset, bar) : inset) - panel;
        int covered = Math.max(0, Math.min(webHeight, webBottom - top));
        return (int)Math.round(covered * (double)viewportHeight / webHeight);
    }

    private boolean update(boolean nextVisible, int bottom) {
        int nextInset = nextVisible ? Math.max(0, bottom) : 0;
        if (visible == nextVisible && inset == nextInset) return false;
        visible = nextVisible; inset = nextInset; return true;
    }
}
