package net.tina.mobile;

import android.content.Context;

import org.json.JSONObject;

/** Public companion and non-private workbench stub with zero location APIs or permissions. */
final class WoeLocationBridge {
    private WoeLocationBridge() { }

    static JSONObject capabilitySummary(Context context) {
        return null;
    }

    static JSONObject captureOnce(Context context, JSONObject request) {
        return NativeCaptureBroker.json(
                "ok", false,
                "state", "rejected",
                "reason", "unsupported_capture_source");
    }
}