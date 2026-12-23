package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;

/** A configured cadence is separate from an active, system-authorized projection. */
final class ScreenReadingSettings {
    private final SharedPreferences prefs;
    ScreenReadingSettings(Context context) { prefs = context.getSharedPreferences("screen_reading_v1", Context.MODE_PRIVATE); }
    int seconds() { return Math.max(1, Math.min(86399, prefs.getInt("seconds", 10))); }
    void seconds(int value) { prefs.edit().putInt("seconds", Math.max(1, Math.min(86399, value))).apply(); }
    boolean adaptive() { return prefs.getBoolean("adaptive", true); }
    void adaptive(boolean value) { prefs.edit().putBoolean("adaptive", value).apply(); }
    boolean proactive() { return prefs.getBoolean("proactive", false); }
    void proactive(boolean value) { prefs.edit().putBoolean("proactive", value).apply(); }
    boolean peekOnDoubleTap() { return prefs.getBoolean("peek_double_tap", true); }
    void peekOnDoubleTap(boolean value) { prefs.edit().putBoolean("peek_double_tap", value).apply(); }
    int desktopSeconds() { return Math.max(1, Math.min(86399, prefs.getInt("desktop_seconds", 10))); }
    void desktopSeconds(int value) { prefs.edit().putInt("desktop_seconds", Math.max(1, Math.min(86399, value))).apply(); }
    boolean desktopAdaptive() { return prefs.getBoolean("desktop_adaptive", true); }
    void desktopAdaptive(boolean value) { prefs.edit().putBoolean("desktop_adaptive", value).apply(); }
    boolean desktopProactive() { return prefs.getBoolean("desktop_proactive", false); }
    void desktopProactive(boolean value) { prefs.edit().putBoolean("desktop_proactive", value).apply(); }
}
