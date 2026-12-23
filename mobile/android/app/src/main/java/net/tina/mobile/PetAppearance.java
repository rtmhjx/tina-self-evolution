package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;

/** These values affect this phone only, never the desktop figure or position. */
final class PetAppearance {
    static final String PET = "pet", BUBBLE = "bubble", CONTROLS = "controls";
    final SharedPreferences prefs;
    PetAppearance(Context context) { prefs = context.getSharedPreferences("pet_appearance_v1", Context.MODE_PRIVATE); }
    int get(String key) { return Math.max(20, Math.min(100, prefs.getInt(key, 100))); }
    void set(String key, int value) { prefs.edit().putInt(key, Math.max(20, Math.min(100, value))).apply(); }
}
