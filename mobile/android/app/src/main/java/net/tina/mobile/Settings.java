package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** Only the connection credential is encrypted. Transcript export never includes it. */
public final class Settings {
    private static final String ALIAS = "tina-mobile-connection-v1";
    static final String PUBLIC_RELAY_ORIGIN = "https://8.137.59.209";
    private static final String PUBLIC_RELAY_SCOPE = PUBLIC_RELAY_ORIGIN + "/_coodock_profile/";
    static final String CLOUD_DOCK_SCOPE = PUBLIC_RELAY_ORIGIN + "/_coodock_cloud/";
    private static final Object CREDENTIAL_LOCK = new Object();
    private final SharedPreferences prefs;
    private final DiagnosticLog diagnostics;
    private final Context context;
    private final boolean includePrivate;
    Settings(Context context) { this(context, true); }
    private Settings(Context context, boolean includePrivate) {
        this.includePrivate = includePrivate;
        this.context = context.getApplicationContext();
        diagnostics = DiagnosticLog.get(context);
        prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE);
        if (!prefs.contains("device_id")) prefs.edit().putString("device_id", UUID.randomUUID().toString()).commit();
        // First install only. An update must never replace an existing connection.
        if (!prefs.contains("endpoint")) {
            try { importBundledConnection(context); } catch (Exception ignored) { }
        }
    }
    Context context() { return context; }
    synchronized String nativeBridgeToken() {
        String value = prefs.getString("native_bridge_token", "");
        if (value.isEmpty()) {
            value = context.getSharedPreferences("shell_config", Context.MODE_PRIVATE).getString("bridge_token", "");
            if (value.isEmpty()) value = UUID.randomUUID().toString() + UUID.randomUUID();
            if (!prefs.edit().putString("native_bridge_token", value).commit()) throw new IllegalStateException("无法保存设备桥身份");
        }
        return value;
    }
    DiagnosticLog diagnostics() { return diagnostics; }
    boolean importBundledConnection(Context context) throws Exception {
        String data = ApkBootstrap.read(context);
        if (data == null) return false;
        importConnection(data);
        return true;
    }
    private static volatile boolean lanReachable = false;
    static boolean isLanReachable() { return lanReachable; }
    static void setLanReachable(boolean value) { lanReachable = value; }

    String deviceId() { return prefs.getString("device_id", ""); }
    String endpoint() {
        if(!"remote_main".equals(mainTarget()))return "http://127.0.0.1:8879/"+("checkpoint".equals(mainTarget())?"checkpoint":"local-main");
        if(!PrivateConversationScope.isPrivate(remoteEndpoint()))return remoteEndpoint();
        try {return connection().storageKey();}catch(Exception error) {return remoteEndpoint()+"#private-unverified";}
    }
    private PrivateConversationSessions.Entry privateSession() {return includePrivate ? new PrivateConversationSessions(context).selected() : null;}
    /** Chat selection never rewrites the independently configured owner/service connection. */
    Settings managementSettings() { return includePrivate ? new Settings(context, false) : this; }
    Connection chatConnection() { return connection(); }
    Connection managementConnection() {
        Connection value = managementSettings().connection();
        if (PrivateConversationScope.isPrivate(value.endpoint)) throw new IllegalStateException("请单独配置原主线管理连接");
        return value;
    }
    Connection serviceConnection() { return managementConnection(); }
    static String managementStamp(Connection connection) {
        try{return connection.endpoint.isEmpty()?"":OwnerConversationRoute.stamp("management",connection.endpoint,connection.credential());}
        catch(Exception unavailable){return "";}
    }
    String serviceStamp() {
        try{return managementStamp(serviceConnection());}catch(Exception unavailable){return "";}
    }
    void recordChatCapabilities(Connection connection, JSONObject health) {
        if(health.has("media_allowed"))prefs.edit().putBoolean("chat_media:"+connection.storageKey(),health.optBoolean("media_allowed")).apply();
    }
    boolean chatMediaAllowed() { return prefs.getBoolean("chat_media:"+chatConnection().storageKey(),true); }
    String remoteEndpoint() {
        PrivateConversationSessions.Entry value=privateSession();String endpoint=value==null?prefs.getString("endpoint", ""):value.endpoint;
        return !includePrivate&&PrivateConversationScope.isPrivate(endpoint)?"":endpoint;
    }
    String lanEndpoint() { return prefs.getString("lan_endpoint:" + remoteEndpoint(), ""); }
    String savedDirectLanEndpoint() { return prefs.getString("lan_endpoint:" + savedDirectEndpoint(), ""); }
    void lanEndpoint(String value) {
        String clean = value == null ? "" : value.trim().replaceAll("/+$", "");
        prefs.edit().putString("lan_endpoint:" + remoteEndpoint(), clean).commit();
    }
    String hostLabel() { return prefs.getString("host_label:" + remoteEndpoint(), ""); }
    void hostLabel(String value) {
        String clean = value == null ? "" : value.trim();
        prefs.edit().putString("host_label:" + remoteEndpoint(), clean).commit();
    }
    boolean worldEnabled(String id, boolean defaultValue) {
        return prefs.getBoolean("world_enabled:" + endpoint() + ":" + id, defaultValue);
    }
    void setWorldEnabled(String id, boolean enabled) {
        prefs.edit().putBoolean("world_enabled:" + endpoint() + ":" + id, enabled).apply();
    }
    boolean hasPublicRelay() { return isPublicRelayEndpoint(remoteEndpoint()) && remoteEndpoint().equals(prefs.getString("relay_endpoint", "")); }
    static boolean isPublicRelayEndpoint(String endpoint) { return endpoint.startsWith(PUBLIC_RELAY_SCOPE); }
    boolean hasCloudDock() { return isCloudDockEndpoint(remoteEndpoint()); }
    static boolean isCloudDockEndpoint(String endpoint) { return CooDockCloudClient.isCloudEndpoint(endpoint); }
    String cloudBotId() { return CooDockCloudClient.botIdFromEndpoint(remoteEndpoint()); }
    String savedDirectEndpoint() { return (hasPublicRelay() || hasCloudDock()) ? prefs.getString("direct_endpoint", "") : remoteEndpoint(); }
    String savedDirectToken(String endpoint) throws Exception {
        if (!hasPublicRelay() && !hasCloudDock()) return remoteToken();
        return savedDirectEndpoint().equals(endpoint.trim().replaceAll("/+$", "")) ? decrypt(prefs.getString("token", "")) : "";
    }
    String remoteToken() throws Exception { PrivateConversationSessions.Entry value=privateSession();return value!=null?value.credential():(hasPublicRelay() || hasCloudDock()) ? "" : decrypt(prefs.getString("token", "")); }
    String mainTarget() { return privateSession()!=null?"remote_main":prefs.getString("main_target", "remote_main"); }
    private SharedPreferences.Editor editTarget(SharedPreferences.Editor edit) {
        return includePrivate?edit.remove("selected_private_session").remove("selected_private_session_value"):edit;
    }
    void mainTarget(String target) {
        if (!java.util.Arrays.asList("local_main", "remote_main", "checkpoint").contains(target)) throw new IllegalArgumentException("未知主线");
        if (!"remote_main".equals(target) && !BuildConfig.LOCAL_WORKBENCH) throw new IllegalStateException("本机主线需要工作台版");
        if (!editTarget(prefs.edit()).putString("main_target", target).commit()) throw new IllegalStateException("主线选择未保存");
    }
    JSONObject connectionProfile() {
        return NativeCaptureBroker.json("profile_id", mainTarget(), "device_id", deviceId(), "channel_url", endpoint(),
                "remote_channel_url", remoteEndpoint(), "lan_channel_url", lanEndpoint(), "lan_active", lanReachable,
                "native_url", BuildConfig.LOCAL_WORKBENCH ? "http://127.0.0.1:" + NativeSurfaceServer.PORT : "");
    }
    /** A SOCKS proxy is opt-in and only applies to the endpoint it was configured for. */
    int socksProxyPort() {
        if (!endpoint().equals(prefs.getString("socks_proxy_endpoint", ""))) return 0;
        int port = prefs.getInt("socks_proxy_port", 0);
        return port >= 1 && port <= 65535 ? port : 0;
    }
    synchronized void socksProxyPort(int port) {
        if (port < 0 || port > 65535) throw new IllegalArgumentException("SOCKS 端口需要在 1 到 65535 之间");
        if (port != 0 && endpoint().isEmpty()) throw new IllegalStateException("请先设置 Coo 地址");
        if (!prefs.edit().putInt("socks_proxy_port", port).putString("socks_proxy_endpoint", port == 0 ? "" : endpoint()).commit())
            throw new IllegalStateException("代理设置未保存");
    }
    boolean worldCapture() { return prefs.getBoolean("world_capture_owner", true); }
    void worldCapture(boolean value) { prefs.edit().putBoolean("world_capture_owner", value).commit(); }
    boolean autoSpeak() { return prefs.getBoolean("auto_speak", false); }
    static final String KEY_VOICE_ALERT_MUTED = "voice_alert_muted";
    static final String KEY_VOICE_PROFILE = "voice_profile";
    boolean voiceAlertMuted() { return prefs.getBoolean(KEY_VOICE_ALERT_MUTED, false); }
    void setVoiceAlertMuted(boolean muted) { prefs.edit().putBoolean(KEY_VOICE_ALERT_MUTED, muted).commit(); }
    String voiceProfile() { return VoiceAlertPolicy.normalizeVoiceProfile(prefs.getString(KEY_VOICE_PROFILE, VoiceAlertPolicy.VOICE_PROFILE_TINA)); }
    void setVoiceProfile(String profile) { prefs.edit().putString(KEY_VOICE_PROFILE, VoiceAlertPolicy.normalizeVoiceProfile(profile)).commit(); }
    void registerVoiceMuteListener(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        if (listener != null) prefs.registerOnSharedPreferenceChangeListener(listener);
    }
    void unregisterVoiceMuteListener(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        if (listener != null) prefs.unregisterOnSharedPreferenceChangeListener(listener);
    }
    boolean petAutoStart() { return prefs.getBoolean("pet_auto_start", true); }
    void petAutoStart(boolean value) { prefs.edit().putBoolean("pet_auto_start", value).apply(); }
    java.util.Map<String,String> knownWorlds() {
        java.util.Map<String,String> result = new java.util.TreeMap<>();
        if (!endpoint().equals(prefs.getString("known_worlds_endpoint", ""))) return result;
        try {
            org.json.JSONArray list = new org.json.JSONArray(prefs.getString("known_worlds", "[]"));
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i); if (item == null) continue;
                String id = item.optString("id", "").trim(); if (!id.isEmpty()) result.put(id, item.optString("label", id));
            }
        } catch (Exception ignored) { }
        return result;
    }
    void knownWorlds(String endpoint, org.json.JSONArray worlds) { prefs.edit().putString("known_worlds_endpoint", endpoint).putString("known_worlds", worlds.toString()).apply(); }
    void autoSpeak(boolean value) { prefs.edit().putBoolean("auto_speak", value).apply(); }
    boolean backgroundEnabled() { return prefs.getBoolean("background_enabled", false); }
    void backgroundEnabled(boolean value) {
        if (!prefs.edit().putBoolean("background_enabled", value).commit()) throw new IllegalStateException("后台设置未保存");
    }
    void importConnection(String json) throws Exception {
        if (json.startsWith("\uFEFF")) json = json.substring(1);
        JSONObject input = new JSONObject(json);
        if(input.has("privateSession")) {
            new PrivateConversationSessions(context).putVerified(input.getString("serviceOrigin"),input.getJSONObject("privateSession"),input.optString("label"));return;
        }
        if (input.optInt("v", 0) == 2 && "starpost".equals(input.optString("app"))) {
            String botId = input.optString("botId", "").trim();
            String botName = input.optString("botName", "").trim();
            if (!botId.isEmpty()) {
                saveCloudBot(botId, botName);
                String ticket = input.optString("pairTicket", "").trim();
                if (!ticket.isEmpty()) {
                    prefs.edit().putString("pending_starpost_pair_bot", botId)
                            .putString("pending_starpost_pair_ticket", ticket).apply();
                }
            }
            return;
        }
        if (input.has("relay")) {
            JSONObject relay = input.getJSONObject("relay");
            if (input.optInt("v", 0) != 1) throw new IllegalArgumentException("公网中转连接版本不受支持");
            savePublicRelay(relay.getString("origin"), relay.getString("key"));
            new EcosystemSessions(context).stageBootstrap(input.optJSONObject("ecosystem"));
            return;
        }
        if (!(input.opt("endpoint") instanceof String)) {
            throw new IllegalArgumentException("连接文件需要 endpoint 文字字段");
        }
        String ep = input.getString("endpoint");
        String tok = input.optString("token", "");
        String pairCode = input.optString("pairCode", "");
        if (!tok.isEmpty()) {
            save(ep, tok);
        } else if (!pairCode.isEmpty()) {
            String clean = ep.trim().replaceAll("/+$", "");
            synchronized (CREDENTIAL_LOCK) {
                editTarget(prefs.edit()).putString("endpoint", clean).putString("pending_pair_code", pairCode).commit();
            }
        } else {
            throw new IllegalArgumentException("连接文件需要 token 或 pairCode 文字字段");
        }
        String lanUrl = input.optString("lanEndpoint", "").trim();
        if (!lanUrl.isEmpty()) {
            lanEndpoint(lanUrl);
        }
        String label = input.optString("hostLabel", input.optString("botName", "")).trim();
        if (!label.isEmpty()) {
            hostLabel(label);
        }
        String memUrl = input.optString("memoryUrl", "").trim();
        String botId = input.optString("botId", "tina-mobile").trim();
        if (!memUrl.isEmpty() || !botId.isEmpty()) {
            prefs.edit().putString("shared_memory_url", memUrl).putString("shared_memory_bot_id", botId).apply();
        }
        org.json.JSONArray preloaded = input.optJSONArray("preloadedWorlds");
        if (preloaded != null && preloaded.length() > 0) {
            knownWorlds(endpoint(), preloaded);
        }
        new EcosystemSessions(context).stageBootstrap(input.optJSONObject("ecosystem"));
    }
    String token() throws Exception { return !"remote_main".equals(mainTarget()) ? nativeBridgeToken() : remoteToken(); }
    /** Capture destination and encrypted credential together; old workers never read new settings. */
    synchronized Connection connection() {
        PrivateConversationSessions.Entry selected=privateSession();
        if(selected!=null) {Connection value=new Connection(selected.endpoint,"");value.decodedToken=selected.credential();return value;}
        if (!"remote_main".equals(mainTarget())) {
            Connection local = new Connection(endpoint(), ""); local.decodedToken = nativeBridgeToken(); return local;
        }
        java.util.Map<String, ?> snapshot = prefs.getAll();
        Object endpoint = snapshot.get("endpoint");
        String address = endpoint instanceof String ? (String) endpoint : "";
        if(!includePrivate&&PrivateConversationScope.isPrivate(address))return new Connection("","");
        boolean relay = isPublicRelayEndpoint(address) && address.equals(snapshot.get("relay_endpoint"));
        boolean cloud = isCloudDockEndpoint(address);
        Object token = snapshot.get(relay ? "relay_token" : "token");
        Object lanObj = snapshot.get("lan_endpoint:" + address);
        String lanAddress = lanObj instanceof String ? (String) lanObj : "";
        Object proxyPort = snapshot.get("socks_proxy_port"), proxyEndpoint = snapshot.get("socks_proxy_endpoint");
        int port = address.equals(proxyEndpoint) && proxyPort instanceof Integer ? (Integer) proxyPort : 0;
        if (port < 0 || port > 65535) port = 0;
        return new Connection(address, lanAddress, cloud ? "" : (token instanceof String ? (String) token : ""), port, relay, cloud);
    }
    /** The public-room identity is usable while a private direct or local target remains selected. */
    Connection worldChatRelayConnection() {
        java.util.Map<String, ?> snapshot = prefs.getAll();
        Object address = snapshot.get("relay_endpoint"), token = snapshot.get("relay_token");
        if (!(address instanceof String) || !isPublicRelayEndpoint((String) address)
                || !(token instanceof String) || ((String) token).isEmpty()) return null;
        return new Connection((String) address, "", (String) token, 0, true, false);
    }
    public static final class Connection {
        final String endpoint;
        final String lanEndpoint;
        private final String encryptedToken;
        final int socksProxyPort;
        final boolean publicRelay;
        final boolean cloudDock;
        private String decodedToken;
        public Connection(String endpoint, String encryptedToken) { this(endpoint, "", encryptedToken, 0); }
        Connection(String endpoint, String encryptedToken, int socksProxyPort) { this(endpoint, "", encryptedToken, socksProxyPort); }
        Connection(String endpoint, String lanEndpoint, String encryptedToken, int socksProxyPort) {
            this(endpoint, lanEndpoint, encryptedToken, socksProxyPort, false, false);
        }
        private Connection(String endpoint, String lanEndpoint, String encryptedToken, int socksProxyPort, boolean publicRelay, boolean cloudDock) {
            this.endpoint = endpoint;
            this.lanEndpoint = lanEndpoint == null ? "" : lanEndpoint;
            this.encryptedToken = encryptedToken;
            if (socksProxyPort < 0 || socksProxyPort > 65535) throw new IllegalArgumentException("Invalid SOCKS port");
            this.socksProxyPort = socksProxyPort;
            this.publicRelay = publicRelay;
            this.cloudDock = cloudDock;
        }
        String cloudBotId() { return CooDockCloudClient.botIdFromEndpoint(endpoint); }
        String transportEndpoint() {
            if(PrivateConversationScope.isPrivate(endpoint))return endpoint;
            return (lanReachable && !lanEndpoint.isEmpty()) ? lanEndpoint : endpoint;
        }
        String storageKey() {
            if(!PrivateConversationScope.isPrivate(endpoint))return endpoint;
            try {return PrivateConversationScope.storageKey(endpoint,credential());}
            catch(Exception error) {throw new IllegalStateException("私人会话凭据不可用",error);}
        }
        synchronized String token() throws Exception {
            if (publicRelay) throw new IllegalStateException("公网中转不使用直连密钥");
            if (cloudDock) throw new IllegalStateException("阿里云通道不使用直连密钥");
            return credential();
        }
        synchronized String credential() throws Exception {
            if (decodedToken == null) decodedToken = decrypt(encryptedToken);
            return decodedToken;
        }
    }
    static String decrypt(String encoded) throws Exception {
        if (encoded.isEmpty()) return "";
        byte[] packed = Base64.decode(encoded, Base64.NO_WRAP);
        if (packed.length < 29) throw new IllegalStateException("连接凭据无法解密，请重新填写");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, packed, 0, 12));
        return new String(cipher.doFinal(packed, 12, packed.length - 12), StandardCharsets.UTF_8);
    }
    void savePublicRelay(String origin, String value) throws Exception {
        savePublicRelay(origin, value, true);
    }
    void saveWorldChatRelayKey(String value) throws Exception {
        savePublicRelay(PUBLIC_RELAY_ORIGIN, value, false);
    }
    private void savePublicRelay(String origin, String value, boolean selectMain) throws Exception {
        if (!PUBLIC_RELAY_ORIGIN.equals(origin) || !value.matches("mck_[A-Za-z0-9_-]{43}"))
            throw new IllegalArgumentException("请输入有效的公网中转密钥");
        String fingerprint = Base64.encodeToString(java.security.MessageDigest.getInstance("SHA-256")
                .digest(value.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        synchronized (CREDENTIAL_LOCK) {
            String savedRelay = prefs.getString("relay_endpoint", "");
            boolean sameKey = !savedRelay.isEmpty() && fingerprint.equals(prefs.getString("relay_fingerprint", ""));
            if (!selectMain && worldChatRelayConnection() != null) {
                if (sameKey) return;
                throw new IllegalStateException("已有公网账号，请在连接设置中更换");
            }
            SharedPreferences.Editor edit = prefs.edit();
            if (selectMain) {
                editTarget(edit).putString("main_target", "remote_main").remove("pending_pair_code");
                if (!hasPublicRelay()) edit.putString("direct_endpoint", remoteEndpoint());
            }
            if (selectMain && sameKey) {
                if (!edit.putString("endpoint", savedRelay).commit()) throw new IllegalStateException("中转设置未保存");
                return;
            }
            String endpoint = PUBLIC_RELAY_SCOPE + UUID.randomUUID();
            if (selectMain) edit.putString("endpoint", endpoint);
            if (!edit.putString("relay_endpoint", endpoint).putString("relay_fingerprint", fingerprint)
                    .putBoolean("relay_bound", false).putString("relay_token", encrypt(value)).commit())
                throw new IllegalStateException("中转设置未保存");
        }
    }
    boolean isCurrentWorldChatRelay(Connection expected) {
        return expected.endpoint.equals(prefs.getString("relay_endpoint", ""));
    }
    private boolean matchesRelay(Connection expected, boolean roomOnly) {
        return roomOnly ? isCurrentWorldChatRelay(expected) : hasPublicRelay() && remoteEndpoint().equals(expected.endpoint);
    }
    String bindPublicRelay(Connection expected, String token, boolean roomOnly) throws Exception {
        if (!token.matches("mcd_[A-Za-z0-9_-]{43}")) throw new IllegalStateException("中转凭据无效");
        synchronized (CREDENTIAL_LOCK) {
            if (!matchesRelay(expected, roomOnly)) throw new InterruptedException();
            String current = prefs.getString("relay_token", "");
            if (prefs.getBoolean("relay_bound", false)) return decrypt(current);
            if (!current.equals(expected.encryptedToken)) throw new InterruptedException();
            if (!prefs.edit().putString("relay_token", encrypt(token)).putBoolean("relay_bound", true).commit())
                throw new IllegalStateException("中转凭据未保存");
            return token;
        }
    }
    String boundPublicRelay(Connection expected, boolean roomOnly) throws Exception {
        synchronized (CREDENTIAL_LOCK) {
            if (!matchesRelay(expected, roomOnly)) throw new InterruptedException();
            return prefs.getBoolean("relay_bound", false) ? decrypt(prefs.getString("relay_token", "")) : null;
        }
    }
    boolean pinPublicRelayConnector(Connection expected, String connector) throws Exception {
        synchronized (CREDENTIAL_LOCK) {
            if (!hasPublicRelay() || !remoteEndpoint().equals(expected.endpoint)) throw new InterruptedException();
            String name = "relay_connector:" + expected.endpoint;
            String pinned = prefs.getString(name, "");
            if (!pinned.isEmpty()) return pinned.equals(connector);
            if (!prefs.edit().putString(name, connector).commit()) throw new IllegalStateException("中转目标未保存");
            return true;
        }
    }
    void saveCloudBot(String botId, String label) {
        String endpoint = CooDockCloudClient.endpointForBot(botId);
        synchronized (CREDENTIAL_LOCK) {
            SharedPreferences.Editor edit = editTarget(prefs.edit())
                    .putString("main_target", "remote_main")
                    .remove("pending_pair_code");
            if (!hasPublicRelay() && !hasCloudDock() && !remoteEndpoint().isEmpty()) {
                edit.putString("direct_endpoint", remoteEndpoint());
            }
            edit.putString("endpoint", endpoint);
            String cleanLabel = label == null ? "" : label.trim();
            if (!cleanLabel.isEmpty()) edit.putString("host_label:" + endpoint, cleanLabel);
            if (!edit.commit()) throw new IllegalStateException("云端 Bot 设置未保存");
        }
    }
    void save(String endpoint, String token) throws Exception {
        URI uri = new URI(endpoint.trim());
        if ((!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) || uri.getHost() == null
                || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("请输入 http(s) 服务地址，密钥填在下面");
        }
        String clean = endpoint.trim().replaceAll("/+$", "");
        if (isPublicRelayEndpoint(clean) || isCloudDockEndpoint(clean)) throw new IllegalArgumentException("请输入 World 直连地址");
        if (token.trim().isEmpty()) throw new IllegalArgumentException("请填写手机接入密钥");
        synchronized (CREDENTIAL_LOCK) {
            if (!editTarget(prefs.edit()).putString("endpoint", clean).putString("direct_endpoint", clean)
                    .putString("token", encrypt(token.trim())).commit()) {
                throw new IllegalStateException("连接设置未保存");
            }
        }
    }
    static String encrypt(String token) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] encrypted = cipher.doFinal(token.getBytes(StandardCharsets.UTF_8));
        byte[] packed = new byte[12 + encrypted.length];
        System.arraycopy(cipher.getIV(), 0, packed, 0, 12);
        System.arraycopy(encrypted, 0, packed, 12, encrypted.length);
        return Base64.encodeToString(packed, Base64.NO_WRAP);
    }
    private static SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
}
