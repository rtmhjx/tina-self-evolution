package net.tina.mobile;

import android.accessibilityservice.AccessibilityService;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityEvent;

/** Optional interaction timing only; window contents and text are never retrieved. */
public final class ScreenTouchService extends AccessibilityService {
    private static volatile long lastTouch;
    static void noteTouch() { lastTouch = SystemClock.elapsedRealtime(); }
    static boolean recent() { return lastTouch > 0 && SystemClock.elapsedRealtime() - lastTouch < 5000; }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event != null) noteTouch();
    }
    @Override public void onInterrupt() { }
}
