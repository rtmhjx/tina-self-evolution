package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONObject;

/** User choices are local; a running Coo session may update only the shared quality controls. */
final class CameraSettings {
    private final SharedPreferences prefs;
    CameraSettings(Context context) { prefs = context.getSharedPreferences("camera_settings_v1", Context.MODE_PRIVATE); }
    String facing() { return prefs.getString("facing", "front"); }
    void facing(String value) { prefs.edit().putString("facing", "back".equals(value) ? "back" : "front").apply(); }
    String quality() { return prefs.getString("quality", "balanced"); }
    int seconds() { return prefs.getInt("interval_sec", 10); }
    boolean adaptive() { return prefs.getBoolean("adaptive", true); }
    boolean proactive() { return prefs.getBoolean("proactive", false); }
    void apply(JSONObject value) {
        SharedPreferences.Editor edit = prefs.edit();
        String q = value.optString("quality", "");
        if (q.equals("low") || q.equals("balanced") || q.equals("high")) edit.putString("quality", q);
        if (value.has("interval_sec")) edit.putInt("interval_sec", Math.max(2, Math.min(120, value.optInt("interval_sec", 10))));
        if (value.has("adaptive")) edit.putBoolean("adaptive", value.optBoolean("adaptive", true));
        if (value.has("proactive")) edit.putBoolean("proactive", value.optBoolean("proactive", false));
        edit.apply();
    }
    JSONObject json() throws Exception {
        return new JSONObject().put("quality", quality()).put("interval_sec", seconds()).put("adaptive", adaptive()).put("proactive", proactive());
    }
}
