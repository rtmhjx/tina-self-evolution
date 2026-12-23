package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.nio.charset.StandardCharsets;

/** Phone-local presentation rules; changing them never edits the source event. */
final class WorldAlertSettings {
    static final String DEFAULT = "";
    static final String ENABLED = "enabled", BUBBLE = "bubble", SHADE = "shade", BANNER = "banner", LOCK = "lock", ALL_EVENTS = "all_events";
    private final SharedPreferences prefs;
    WorldAlertSettings(Context context) { prefs = context.getSharedPreferences("world_alerts_v1", Context.MODE_PRIVATE); }
    private String key(String source, String option) {
        return (source.isEmpty() ? "default" : Base64.encodeToString(source.getBytes(StandardCharsets.UTF_8), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING)) + ":" + option;
    }
    private boolean initial(String option) { return !BANNER.equals(option) && !LOCK.equals(option) && !ALL_EVENTS.equals(option); }
    boolean get(String source, String option) {
        String id = key(source, option);
        if (prefs.contains(id)) return prefs.getBoolean(id, initial(option));
        return source.isEmpty() ? initial(option) : prefs.getBoolean(key(DEFAULT, option), initial(option));
    }
    void set(String source, String option, boolean value) {
        java.util.Set<String> sources = new java.util.HashSet<>(prefs.getStringSet("sources", java.util.Collections.emptySet()));
        if (!source.isEmpty()) sources.add(source);
        prefs.edit().putStringSet("sources", sources).putBoolean(key(source, option), value).apply();
    }
    java.util.Set<String> customSources() { return new java.util.TreeSet<>(prefs.getStringSet("sources", java.util.Collections.emptySet())); }
    void addSource(String source) {
        java.util.Set<String> sources = new java.util.HashSet<>(prefs.getStringSet("sources", java.util.Collections.emptySet()));
        sources.add(source); prefs.edit().putStringSet("sources", sources).apply();
    }
    void reset(String source) {
        SharedPreferences.Editor edit = prefs.edit();
        for (String option : new String[]{ENABLED, BUBBLE, SHADE, BANNER, LOCK, ALL_EVENTS}) edit.remove(key(source, option));
        edit.apply();
    }
}
