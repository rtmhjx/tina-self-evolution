package net.tina.mobile;
import org.json.JSONObject;
import org.json.JSONArray;
import java.net.HttpURLConnection;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/** All native World lists and actions use this captured target and the same public contracts. */
final class WorldHostClient {
    private final android.content.Context context;
    private final Settings.Connection connection;
    private final boolean local;
    WorldHostClient(Settings settings) { context = settings.context(); connection = settings.managementConnection(); local = !"remote_main".equals(settings.managementSettings().mainTarget()); }
    JSONObject request(String path, String method, JSONObject body) throws Exception {
        return request(path, method, body, "");
    }
    private JSONObject request(String path, String method, JSONObject body, String deployment) throws Exception {
        String route = local ? path : "/v1/desktop/public";
        JSONObject payload = local ? body : NativeCaptureBroker.json("path", path, "method", method, "body", body);
        if (!local && !deployment.isEmpty()) payload.put("expectedDeployment", deployment);
        if (!local && connection.cloudDock) {
            try {
                return CooDockCloudClient.requestJson(context, connection, "POST", route, payload);
            } catch (SyncHttpFailure failure) {
                int status = failure.status;
                throw new IllegalStateException(switch (failure.code) {
                    case "电脑控制台与 CooDock 当前部署不匹配，请重新选择目标", "电脑正在启动，请先刷新状态",
                         "电脑控制台暂不可达，请刷新状态", "未收到电脑动作回执，请刷新状态后核对结果" -> failure.code;
                    default -> switch (status) {
                        case 401, 403 -> "当前云端连接没有此操作的授权";
                        case 404 -> "当前宿主未提供该接口";
                        case 502 -> "未收到完整回执，请刷新宿主状态";
                        case 503 -> "当前宿主暂不可用，请刷新状态";
                        default -> "宿主返回 HTTP " + status;
                    };
                });
            }
        }
        HttpURLConnection req = CooHttp.open(connection, route);
        try {
            req.setRequestMethod(local ? method : "POST"); req.setConnectTimeout(5000); req.setReadTimeout(30000); req.setInstanceFollowRedirects(false);
            req.setRequestProperty("Authorization", "Bearer " + connection.token());
            if (payload != null) {
                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                req.setDoOutput(true); req.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = req.getOutputStream()) { out.write(bytes); }
            }
            int status = req.getResponseCode();
            if (status / 100 != 2) {
                SyncHttpFailure failure = SyncHttpFailure.read(status, req.getErrorStream());
                throw new IllegalStateException(switch (failure.code) {
                    case "电脑控制台与 CooDock 当前部署不匹配，请重新选择目标", "电脑正在启动，请先刷新状态",
                         "电脑控制台暂不可达，请刷新状态", "未收到电脑动作回执，请刷新状态后核对结果" -> failure.code;
                    default -> switch (status) {
                        case 401, 403 -> "当前连接没有此操作的授权";
                        case 404 -> "当前宿主未提供该接口";
                        case 502 -> "未收到完整回执，请刷新宿主状态";
                        case 503 -> "当前宿主暂不可用，请刷新状态";
                        default -> "宿主返回 HTTP " + status;
                    };
                });
            }
            try (InputStream in = req.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] bytes = new byte[4096]; int n;
                while ((n = in.read(bytes)) >= 0) { if (out.size()+n > 4*1024*1024) throw new IllegalStateException(); out.write(bytes, 0, n); }
                return new JSONObject(out.toString("UTF-8"));
            }
        } finally { req.disconnect(); }
    }
    JSONObject worlds() throws Exception { return request("/api/worlds", "GET", null); }
    JSONObject worlds(String deployment) throws Exception { return request("/api/worlds", "GET", null, deployment); }
    JSONObject manifest() throws Exception { return request("/api/webui/manifest", "GET", null); }
    JSONObject configGroups() throws Exception { return request("/api/config", "GET", null); }
    JSONObject saveConfigGroup(String groupId, JSONObject values) throws Exception {
        return request("/api/config", "POST", NativeCaptureBroker.json("group", groupId, "values", values));
    }
    JSONObject providers() throws Exception { return request("/api/providers", "GET", null); }
    JSONObject activateProvider(String name) throws Exception {
        return request("/api/providers/" + java.net.URLEncoder.encode(name, "UTF-8") + "/activate", "POST", new JSONObject());
    }
    JSONObject prompts() throws Exception { return request("/api/prompts", "GET", null); }
    JSONObject promptPrefix() throws Exception { return request("/api/prompts/prefix", "GET", null); }
    JSONObject reloadPromptPrefix() throws Exception { return request("/api/session/reload-prefix", "POST", new JSONObject()); }
    JSONObject savePrompt(String key, String content, String baseRevision) throws Exception {
        JSONObject body = NativeCaptureBroker.json("key", key, "content", content);
        if (baseRevision != null && !baseRevision.isEmpty()) body.put("baseRevision", baseRevision);
        return request("/api/prompts", "POST", body);
    }
    JSONObject extensions() throws Exception { return request("/api/extensions", "GET", null); }
    JSONObject extensions(String deployment) throws Exception { return request("/api/extensions", "GET", null, deployment); }
    JSONObject extension(String name, String deployment) throws Exception {
        JSONArray extensions = extensions(deployment).getJSONArray("extensions");
        for (int i = 0; i < extensions.length(); i++) {
            JSONObject entry = extensions.optJSONObject(i);
            if (entry != null && name.equals(entry.optString("name"))) return entry;
        }
        return null;
    }
    JSONObject lifecycle() throws Exception { return request("/api/run/lifecycle", "GET", null); }
    JSONObject status(String deployment) throws Exception { return request("/api/status", "GET", null, deployment); }
    JSONObject searchMarket(String kind, String deployment) throws Exception {
        String q = (kind == null || kind.isEmpty()) ? "" : ("?kind=" + java.net.URLEncoder.encode(kind, "UTF-8"));
        return request("/api/extensions/search" + q, "GET", null, deployment);
    }
    JSONObject installRemoteExtension(String name, String version, String deployment) throws Exception {
        JSONObject body = NativeCaptureBroker.json("name", name);
        if (version != null && !version.trim().isEmpty()) body.put("version", version.trim());
        return request("/api/extensions/install", "POST", body, deployment);
    }
    JSONObject uninstallRemoteExtension(String name) throws Exception {
        return request("/api/extensions/uninstall", "POST", NativeCaptureBroker.json("name", name));
    }
    JSONObject restartWorld(String id, String deployment) throws Exception {
        return request("/api/worlds/restart", "POST", NativeCaptureBroker.json("id", id), deployment);
    }
    boolean isCurrent(Settings settings) {
        String stamp = Settings.managementStamp(connection);
        return !stamp.isEmpty() && stamp.equals(Settings.managementStamp(settings.managementConnection()));
    }
    String targetLabel() { return local ? "此手机" : "当前管理连接的电脑"; }
    boolean local() { return local; }
    JSONObject configure(String id, JSONObject settings, JSONObject secrets, boolean wake) throws Exception {
        if (!local) throw new IllegalStateException("异机配置使用主线公开控制台");
        return request("/api/worlds/" + java.net.URLEncoder.encode(id,"UTF-8") + "/config", "POST",
                NativeCaptureBroker.json("settings",settings,"secrets",secrets,"wake_events",wake));
    }
    JSONObject install(android.content.Context context, android.net.Uri uri) throws Exception {
        if (!local) throw new IllegalStateException("异机安装使用主线公开扩展市场");
        java.io.File imports = new java.io.File(context.getFilesDir(),"cortico/imports");
        if (!imports.isDirectory() && !imports.mkdirs()) throw new IllegalStateException();
        java.io.File file = new java.io.File(imports,"world-"+java.util.UUID.randomUUID()+".tgz");
        try (InputStream in=context.getContentResolver().openInputStream(uri); OutputStream out=new java.io.FileOutputStream(file)) {
            if(in==null)throw new IllegalStateException("无法读取 World 包"); byte[] buffer=new byte[8192];int n;long size=0;
            while((n=in.read(buffer))>=0){size+=n;if(size>128L*1024*1024)throw new IllegalArgumentException("World 包过大");out.write(buffer,0,n);}
        }
        return request("/api/worlds/install","POST",NativeCaptureBroker.json("path",file.getPath()));
    }
    JSONObject enabled(String id, boolean value) throws Exception {
        return request(local ? "/api/worlds/" + java.net.URLEncoder.encode(id, "UTF-8") + "/enable" : "/api/worlds/activation", "POST", NativeCaptureBroker.json("id", id, "enabled", value));
    }
    JSONObject visible(String id, boolean value) throws Exception {
        return request("/api/worlds/visibility", "POST", NativeCaptureBroker.json("id", id, "visible", value));
    }
    void openPanel(android.app.Activity activity, String url, String title) throws Exception {
        android.content.Intent intent = new android.content.Intent(activity, WorldPanelActivity.class).putExtra("url", url).putExtra("title", title);
        if (local) intent.putExtra("bridge_token", connection.token());
        activity.startActivity(intent);
    }
}
