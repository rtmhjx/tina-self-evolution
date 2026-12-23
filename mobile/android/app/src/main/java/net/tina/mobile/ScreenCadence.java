package net.tina.mobile;

/** Pure cadence logic: content stays outside the sampler and no model is called here. */
final class ScreenCadence {
    private ScreenCadence() {}
    static long intervalMs(int seconds, boolean adaptive, double change, boolean recentTouch) {
        long base = Math.max(1, Math.min(86399, seconds)) * 1000L;
        if (!adaptive) return base;
        if (recentTouch || change >= .045) return Math.max(1000L, base / 2);
        if (change < .008) return Math.min(86399000L, base * 3);
        return base;
    }
}
