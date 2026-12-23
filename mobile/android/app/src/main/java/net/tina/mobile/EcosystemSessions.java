package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;
import net.coodock.auth.SessionPersistence;

/** Host-owned credential slot. Service UI and the future common identity provider use the same API. */
public final class EcosystemSessions {
    public static final String HOST_IDENTITY_SLOT = "ffa-host";
    private static final String KEY = "coodock-ecosystem-v1";
    private static final String INDEPENDENT = "independent-services-v1";
    private static final String SCOPE_MODE = "independent-services-enabled";
    static final Object LOCK = new Object();
    private static final LoginBatchGuard LOGINS = new LoginBatchGuard();
    private final Context context;
    private final SharedPreferences prefs;
    private final String scope;

    public EcosystemSessions(Context context) {
        this.context = context.getApplicationContext();
        prefs = this.context.getSharedPreferences("ecosystem_sessions", Context.MODE_PRIVATE);
        // Brand-new social-only installations must not become tied to a future Dock.
        // Existing installations retain their legacy profile until explicitly migrated.
        if (prefs.getAll().isEmpty() && this.context.getSharedPreferences("connection",Context.MODE_PRIVATE)
                .getString("endpoint", "").isEmpty())
            prefs.edit().putBoolean(SCOPE_MODE,true).commit();
        scope = selectedScope();
    }
    private String selectedScope() {
        if (prefs.getBoolean(SCOPE_MODE, false)) return INDEPENDENT;
        return legacyScope();
    }
    private String legacyScope() {
        SharedPreferences connection=context.getSharedPreferences("connection",Context.MODE_PRIVATE);
        String target=connection.getString("main_target","remote_main");
        return SessionPersistence.selectedScope(target,connection.getString("endpoint","standalone"),
            "http://127.0.0.1:8879/local-main","http://127.0.0.1:8879/checkpoint");
    }
    public boolean isIndependent() { return prefs.getBoolean(SCOPE_MODE, false); }
    /** Copy only the currently selected legacy social sessions. Old profiles are never removed. */
    public void useIndependentScope() {
        synchronized (LOCK) {
            if (isIndependent()) return;
            if (!isCurrentScope()) throw new IllegalStateException("连接已改变，请重新打开账号页面");
            SharedPreferences.Editor edit=prefs.edit();
            for(String id:List.of("starpost","flower-town","bottle")) {
                String destination=INDEPENDENT+"|"+id;
                if (prefs.contains(destination)) throw new IllegalStateException("独立服务账号已存在，无法自动覆盖");
                String old=prefs.getString(name(id),"");
                if (!old.isEmpty()) edit.putString(destination,old);
                edit.putLong("revision:"+destination,prefs.getLong("revision:"+destination,0)+1);
            }
            // Do not copy handoff, catalog or private channel state: they belong to the old World.
            if(!edit.putBoolean(SCOPE_MODE,true).commit())throw new IllegalStateException("独立服务账号未保存");
        }
    }
    public void setIndependent(boolean enabled) {
        if (!enabled) { useConnectionScope(); return; }
        synchronized (LOCK) {
            if (!isCurrentScope()) throw new IllegalStateException("连接已改变");
            if (prefs.getBoolean("independent-services-initialized", false)) {
                if (!prefs.edit().putBoolean(SCOPE_MODE, true).commit()) throw new IllegalStateException("无法切换服务空间");
            } else useIndependentScope();
        }
    }

    private void useConnectionScope() {
        synchronized (LOCK) {
            if (!isCurrentScope() || !prefs.edit().putBoolean(SCOPE_MODE, false)
                    .putBoolean("independent-services-initialized", true).commit())
                throw new IllegalStateException("无法切换服务空间");
        }
    }

    public JSONObject hostIdentity() {
        JSONObject identity = readHostIdentity();
        return identity != null && identity.optLong("expiresAt") > System.currentTimeMillis() ? identity : null;
    }

    public String hostIdentityState() {
        JSONObject identity = readHostIdentity();
        if (identity == null) return "none";
        return identity.optLong("expiresAt") > System.currentTimeMillis() ? "active" : "expired";
    }

    private JSONObject readHostIdentity() {
        synchronized (LOCK) {
            String raw = prefs.getString(HOST_IDENTITY_SLOT, "");
            if (raw.isEmpty()) return null;
            try {
                return new JSONObject(decrypt(raw));
            } catch (Exception unavailable) { return null; }
        }
    }

    public void saveHostIdentity(JSONObject identity) {
        synchronized (LOCK) {
            try {
                JSONObject copy = new JSONObject(identity.toString());
                if (!"https://ffahub.net".equals(copy.opt("issuer")) ||
                        !(copy.opt("subject") instanceof String) || copy.getString("subject").trim().isEmpty() ||
                        !(copy.opt("bearerSecret") instanceof String) || copy.getString("bearerSecret").trim().isEmpty() ||
                        copy.getLong("expiresAt") <= System.currentTimeMillis())
                    throw new IllegalArgumentException("宿主身份无效或已过期");
                commitValues(java.util.Map.of(HOST_IDENTITY_SLOT, encrypt(copy.toString())));
            } catch (IllegalArgumentException e) { throw e; }
            catch (Exception e) { throw new IllegalStateException("无法保存宿主身份", e); }
        }
    }

    public void clearHostIdentity() {
        synchronized (LOCK) { commitValues(java.util.Collections.singletonMap(HOST_IDENTITY_SLOT, null)); }
    }

    public boolean isCurrentScope() { return scope.equals(selectedScope()); }
    private String name(String id) { return scope + "|" + id; }
    private String sessionName(String id) {
        return List.of("starpost","flower-town","bottle").contains(id)?name(id):
            "service:"+new JSONArray().put(scope).put(id).toString();
    }
    /** Atomic snapshot and compare/write for clients which must not restore an externally replaced login. */
    public static final class SessionSnapshot {
        public final JSONObject session;
        public final String revision;
        private SessionSnapshot(JSONObject session, String revision) { this.session=session; this.revision=revision; }
    }
    private String revision(String serviceId) {
        try {
            String raw=prefs.getString(sessionName(serviceId), "")+"\n"+prefs.getLong("revision:"+sessionName(serviceId),0)
                +("coodock-private".equals(serviceId)?"\n"+prefs.getString("private-directory-revision",""):"");
            return Base64.encodeToString(java.security.MessageDigest.getInstance("SHA-256")
                    .digest(raw.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        } catch (Exception error) { throw new IllegalStateException("无法读取服务会话修订",error); }
    }
    public SessionSnapshot inspectSession(String serviceId) {
        synchronized(LOCK) { return new SessionSnapshot(session(serviceId),revision(serviceId)); }
    }
    public SessionSnapshot compareAndPutSession(String serviceId, String expectedRevision, JSONObject value) {
        synchronized(LOCK) {
            if(!isCurrentScope() || !revision(serviceId).equals(expectedRevision)) return null;
            putSession(serviceId,value);
            return inspectSession(serviceId);
        }
    }
    public SessionSnapshot compareAndClearSession(String serviceId, String expectedRevision) {
        synchronized(LOCK) {
            if(!isCurrentScope() || !revision(serviceId).equals(expectedRevision)) return null;
            clearSession(serviceId);
            return inspectSession(serviceId);
        }
    }
    public JSONObject session(String serviceId) {
        synchronized (LOCK) {
            try {
                String raw = prefs.getString(sessionName(serviceId), "");
                return raw.isEmpty() ? null : new JSONObject(decrypt(raw));
            } catch (Exception unavailable) { return null; }
        }
    }
    public void putSession(String serviceId, JSONObject session) {
        try { putSessions(new JSONArray().put(new JSONObject(session.toString()).put("serviceId",serviceId))); }
        catch (Exception error) { throw new IllegalStateException("无法保存服务会话", error); }
    }
    public boolean supportsService(String serviceId) {
        if(List.of("starpost", "flower-town", "bottle", "coodock-private", "coodock-cloud").contains(serviceId)) return true;
        JSONArray entries=catalog();
        for(int i=0;i<entries.length();i++) {
            JSONObject entry=entries.optJSONObject(i);
            if(entry!=null&&serviceId.equals(entry.optString("id")))return true;
        }
        return false;
    }
    /** One commit after the entire author-verified batch has been encrypted. */
    public void putSessions(JSONArray sessions) { persistSessions(sessions,null); }
    public final class LoginAttempt {
        private final List<String> services;
        private final LoginBatchGuard.Ticket ticket;
        private LoginAttempt(List<String> services) {
            this.services=List.copyOf(services);
            ticket=LOGINS.begin(loginScope(),this.services,revisions(this.services));
        }
    }
    private String loginScope() { return context.getPackageName()+"\n"+scope+"\n"+(isIndependent()?"independent":new Settings(context).serviceStamp()); }
    private java.util.Map<String,String> revisions(List<String> services) {
        java.util.Map<String,String> result=new java.util.LinkedHashMap<>();
        for(String id:services)result.put(id,revision(id));return result;
    }
    public LoginAttempt beginLogin(List<String> services) {
        synchronized(LOCK) {
            if(services.isEmpty()||services.stream().anyMatch(id->!supportsService(id)))throw new IllegalArgumentException("未知服务");
            return new LoginAttempt(services);
        }
    }
    public boolean isCurrentLogin(LoginAttempt attempt) {
        synchronized(LOCK) { return isCurrentScope()&&LOGINS.current(attempt.ticket,loginScope(),revisions(attempt.services)); }
    }
    public void cancelLogin(LoginAttempt attempt) { synchronized(LOCK) { LOGINS.cancel(attempt.ticket); } }
    public void completeLogin(LoginAttempt attempt,JSONArray sessions) {
        synchronized(LOCK) {
            if(!isCurrentLogin(attempt))throw new IllegalStateException("AUTH_LOGIN_SUPERSEDED");
            for(int i=0;i<sessions.length();i++)
                if(!attempt.services.contains(sessions.optJSONObject(i).optString("serviceId")))throw new IllegalArgumentException("未申请的服务");
            persistSessions(sessions,null);
            LOGINS.committed(attempt.ticket,revisions(attempt.services));
        }
    }
    private void persistSessions(JSONArray sessions,String consumedHandoff) {
        synchronized (LOCK) {
            try {
                if(!isCurrentScope())throw new IllegalStateException("登录期间连接已改变");
                if(consumedHandoff!=null&&!consumedHandoff.equals(prefs.getString(name("handoff"),"")))
                    throw new IllegalStateException("待兑换连接已改变");
                if(sessions==null||sessions.length()==0)throw new IllegalArgumentException("没有服务会话");
                java.util.Map<String,String> updates=new java.util.LinkedHashMap<>();
                java.util.Set<String> ids=new java.util.HashSet<>();
                for(int i=0;i<sessions.length();i++) {
                    JSONObject value=new JSONObject(sessions.getJSONObject(i).toString());
                    String serviceId=value.getString("serviceId");
                    if(!supportsService(serviceId)||!ids.add(serviceId))throw new IllegalArgumentException("未知或重复的服务");
                    String key=sessionName(serviceId);
                    updates.put(key,encrypt(value.toString()));
                    if("coodock-private".equals(serviceId))PrivateConversationSessions.stage(context,value.getString("serviceOrigin"),value,value.optString("label"),updates);
                }
                if(consumedHandoff!=null) {
                    updates.put(name("handoff"),null);
                }
                commitValues(updates);
            } catch (Exception error) { throw new IllegalStateException("无法保存服务会话", error); }
        }
    }
    private void commitValues(java.util.Map<String,String> updates) {
        SessionPersistence.commit(new SessionPersistence.Store() {
            public String read(String key) { return prefs.getString(key,null); }
            public boolean commit(java.util.Map<String,String> values) {
                SharedPreferences.Editor edit=prefs.edit();
                for(java.util.Map.Entry<String,String> item:values.entrySet()) {
                    if(item.getValue()==null)edit.remove(item.getKey());else edit.putString(item.getKey(),item.getValue());
                    edit.putLong("revision:"+item.getKey(),prefs.getLong("revision:"+item.getKey(),0)+1);
                }
                return edit.commit();
            }
        },updates);
    }
    public void clearSession(String serviceId) { synchronized (LOCK) {
        if("coodock-private".equals(serviceId)) {
            try { new PrivateConversationSessions(context).removeForService(session(serviceId)); }
            catch(Exception failure){throw new IllegalStateException("私人会话退出未保存",failure);}
        }
        java.util.Map<String,String> updates=new java.util.LinkedHashMap<>();updates.put(sessionName(serviceId),null);commitValues(updates);
    } }
    public void stageBootstrap(JSONObject ecosystem) throws Exception {
        if (ecosystem == null) return;
        SharedPreferences.Editor edit = prefs.edit();
        JSONArray services = ecosystem.optJSONArray("services");
        if (services != null) edit.putString(name("catalog"), services.toString());
        JSONObject handoff = ecosystem.optJSONObject("handoff");
        String fingerprint=handoff==null?"":Base64.encodeToString(java.security.MessageDigest.getInstance("SHA-256")
                .digest(handoff.optString("ticket").getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
        if (handoff != null && !fingerprint.equals(prefs.getString(name("stagedTicket"), ""))) {
            handoff.put("operationId", java.util.UUID.randomUUID().toString());
            edit.putString(name("handoff"), encrypt(handoff.toString()));
            edit.putString(name("stagedTicket"), fingerprint);
        }
        if (!edit.commit()) throw new IllegalStateException("服务连接未保存");
    }
    void importInstalledBootstrap(Settings settings) throws Exception {
        FfaHubAuthDriver.install(context);
        settings=settings.managementSettings();
        String raw=ApkBootstrap.read(context);if(raw==null)return;
        JSONObject bootstrap=new JSONObject(raw);
        boolean same=bootstrap.optString("endpoint").replaceAll("/+$", "").equals(settings.remoteEndpoint());
        JSONObject relay=bootstrap.optJSONObject("relay");
        if(relay!=null&&settings.hasPublicRelay())same=relay.optString("key").equals(settings.connection().credential());
        if(same)stageBootstrap(bootstrap.optJSONObject("ecosystem"));
    }
    public JSONArray catalog() {
        try { return new JSONArray(prefs.getString(name("catalog"), "[]")); }
        catch (Exception ignored) { return new JSONArray(); }
    }
    /** Run on an IO thread. The channel credential stays outside every third-party page. */
    public boolean receiveHandoff(Settings settings) throws Exception {
        settings=settings.managementSettings();
        final String encrypted;
        synchronized (LOCK) { encrypted = prefs.getString(name("handoff"), ""); }
        if (encrypted.isEmpty()) return false;
        JSONObject ticket = new JSONObject(decrypt(encrypted));
        JSONObject input = new JSONObject().put("ticket", ticket.getString("ticket"))
                .put("deviceId", settings.deviceId()).put("operationId",ticket.getString("operationId"));
        String endpoint = ticket.optString("endpoint", "/v1/ecosystem/handoff");
        if (!"/v1/ecosystem/handoff".equals(endpoint)) throw new IllegalArgumentException("未知会话交接接口");
        JSONObject result = request(settings, "POST", endpoint, input);
        JSONArray sessions = result.optJSONArray("sessions");
        if (sessions == null) throw new IllegalStateException("服务未返回会话");
        // The same atomic batch path handles driver login and handoff, including rollback.
        persistSessions(sessions,encrypted);
        return true;
    }
    JSONObject refresh(Settings settings) throws Exception {
        settings = settings.managementSettings();
        receiveHandoff(settings);
        JSONObject result = request(settings, "GET", "/v1/ecosystem", null);
        JSONArray services = result.optJSONArray("services");
        if (services != null) prefs.edit().putString(name("catalog"), services.toString()).commit();
        return result;
    }
    static JSONObject request(Settings settings, String method, String path, JSONObject input) throws Exception {
        settings = settings.managementSettings();
        Settings.Connection profile = settings.serviceConnection();
        if (profile.cloudDock) {
            return CooDockCloudClient.requestJson(settings.context(), profile, method, path, input);
        }
        if (profile.publicRelay) {
            PublicRelayClient relay = new PublicRelayClient(settings, profile);
            try { relay.discover(); return relay.request(method, path, input); }
            finally { relay.close(); }
        }
        HttpURLConnection call = CooHttp.open(profile, path);
        try {
            call.setConnectTimeout(8000); call.setReadTimeout(12000); call.setRequestMethod(method);
            call.setRequestProperty("Authorization", "Bearer " + profile.token());
            if (input != null) {
                byte[] bytes = input.toString().getBytes(StandardCharsets.UTF_8);
                call.setDoOutput(true); call.setRequestProperty("Content-Type", "application/json");
                call.setFixedLengthStreamingMode(bytes.length);
                try (java.io.OutputStream out = call.getOutputStream()) { out.write(bytes); }
            }
            int status = call.getResponseCode();
            if (status < 200 || status >= 300) throw new IllegalStateException(status == 404 ? "此 Coo 尚未加载服务接入更新" : status==410 ? "服务登录交接已过期，请从 World 重新打印连接；也可使用服务原有登录。" : "服务连接暂不可用（" + status + "）");
            try (InputStream stream=call.getInputStream(); ByteArrayOutputStream buffer=new ByteArrayOutputStream()) {
                byte[] bytes=new byte[8192]; int count;
                int limit="/v1/ecosystem/invoke".equals(path)?16*1024*1024:256*1024;
                while ((count=stream.read(bytes))>=0) { if(buffer.size()+count>limit) throw new IllegalStateException("服务响应过大"); buffer.write(bytes,0,count); }
                return new JSONObject(buffer.toString(StandardCharsets.UTF_8.name()));
            }
        } finally { call.disconnect(); }
    }
    private static SecretKey key() throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if(store.containsAlias(KEY)) return (SecretKey)store.getKey(KEY,null);
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    private static String encrypt(String text) throws Exception {
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE,key());
        return Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(cipher.doFinal(text.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
    }
    private static String decrypt(String text) throws Exception {
        String[] parts=text.split(":",2); Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));
        return new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
    }
}
