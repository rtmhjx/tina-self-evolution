package net.tina.mobile;

import android.app.Activity;
import android.content.Context;
import android.widget.LinearLayout;
import org.json.JSONObject;
import java.util.function.Consumer;

/** Public builds strip private OTA update code, UI, and install permissions completely. */
final class AppSelfUpdateGate {
    private AppSelfUpdateGate() { }
    static boolean enabled() { return false; }
    static void observeServerPayload(Context context, Settings.Connection connection, JSONObject payload) { }
    static void attachSettingsCard(Activity activity, LinearLayout parent, Settings settings, Consumer<String> toast) { }
    static void maybePromptOnServerPush(Activity activity, Settings settings, Consumer<String> toast) { }
}
