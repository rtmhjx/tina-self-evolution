package net.tina.mobile;
import android.content.Context;
import org.json.JSONObject;

/** Single selected target. Model keys and Memory bindings are separate from transport credentials. */
final class HostConnectionProfiles {
    static void refreshProjection(Context context) {
        if (!BuildConfig.LOCAL_WORKBENCH || !new java.io.File(context.getFilesDir(),"cortico/host-config.json").isFile()) return;
        try {
            Class<?> type=Class.forName("net.tina.mobile.ShellRuntime");
            Object runtime=type.getMethod("get",Context.class).invoke(null,context);
            type.getMethod("saveConfig",JSONObject.class).invoke(runtime,new JSONObject());
        } catch (Exception unavailable) { /* The authoritative connection remains in Settings. No engine is started. */ }
    }
    static JSONObject workspaceOnly(JSONObject value) {
        for(String key:new String[]{"server_url","server_token","server_device_id","device_id","main_target","conversation_mode"}) value.remove(key);
        return value;
    }
    static JSONObject apply(Context context, JSONObject config, boolean secrets) throws Exception {
        Settings settings = new Settings(context).managementSettings();
        config.put("server_url", (settings.hasPublicRelay() || settings.hasCloudDock()) ? "" : settings.remoteEndpoint())
                .put("server_device_id", settings.deviceId()).put("device_id", settings.deviceId());
        String target = settings.mainTarget();
        config.put("main_target", target).put("conversation_mode", "local_main".equals(target) ? "core" : "checkpoint".equals(target) ? "local" : "server");
        config.put("runtime_mode", "sockets");
        if (secrets) config.put("server_token", settings.remoteToken()).put("bridge_token", settings.nativeBridgeToken()).put("native_surface_url", "http://127.0.0.1:8880");
        return config;
    }
    static void save(Context context, JSONObject input) throws Exception {
        Settings settings = new Settings(context).managementSettings();
        String before=settings.connectionProfile().toString(), beforeToken=settings.remoteToken();
        if (input.has("server_url") || input.has("server_token")) {
            String endpoint = input.optString("server_url", settings.remoteEndpoint());
            String token = input.optString("server_token"); if (token.isEmpty()) token = settings.remoteToken();
            if (!endpoint.isEmpty()) settings.save(endpoint, token);
        }
        if (input.has("main_target")) settings.mainTarget(input.getString("main_target"));
        else if (input.has("conversation_mode")) selectMode(context, input.getString("conversation_mode"));
        if (!before.equals(settings.connectionProfile().toString()) || !beforeToken.equals(settings.remoteToken()))
            MobileRuntime.get(context).configurationChanged();
    }
    static void selectMode(Context context, String mode) {
        new Settings(context).managementSettings().mainTarget("core".equals(mode) ? "local_main" : "local".equals(mode) ? "checkpoint" : "remote_main");
    }
}
