package net.tina.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;

/** Local directory of verified service sessions. Importing never selects a conversation. */
public final class PrivateConversationSessions {
    private final Context context;
    private final SharedPreferences sessions, connection;
    public PrivateConversationSessions(Context context) {
        this.context=context.getApplicationContext();
        sessions=this.context.getSharedPreferences("ecosystem_sessions",0);
        connection=this.context.getSharedPreferences("connection",0);
    }
    public static final class Entry {
        public final String id, label, issuer, subject, principalType, botId, conversationId, endpoint;
        public final long expiresAt;
        private final String token;
        Entry(String id,JSONObject value) throws Exception {
            this.id=id;label=value.optString("label",value.getString("botId"));issuer=value.getString("issuer");
            subject=value.getString("subject");principalType=value.getString("principalType");botId=value.getString("botId");conversationId=value.getString("conversationId");
            endpoint=value.getString("endpoint");expiresAt=value.getLong("expiresAt");token=value.getJSONObject("credential").getString("accessToken");
        }
        public boolean available(){return expiresAt>System.currentTimeMillis();}
        String credential(){return token;}
    }
    static String stage(Context context,String origin,JSONObject session,String label,Map<String,String> updates) throws Exception {
        String actualDevice=context.getSharedPreferences("connection",0).getString("device_id","");
        String cid=session.getString("conversationId"),path="/relay/private/"+cid;
        String endpoint=PrivateSessionIdentity.endpoint(origin,cid,session.getString("endpointPath"));
        if(!cid.matches("cv_[a-f0-9]{32}")||!path.equals(session.getString("endpointPath"))||
            !"coodock-private".equals(session.getString("serviceId"))||!"connected".equals(session.getString("serviceState"))||
            actualDevice.isEmpty()||!actualDevice.equals(session.getString("deviceId"))||session.getLong("expiresAt")<=System.currentTimeMillis())
            throw new IllegalArgumentException("私人会话回包与当前设备不匹配或已过期");
        String type=session.getString("principalType");
        if(!List.of("human","bot").contains(type)||session.getJSONObject("credential").getString("accessToken").isEmpty())
            throw new IllegalArgumentException("私人会话主体或凭据缺失");
        boolean scoped=false;JSONArray scopes=session.getJSONArray("scopes");
        for(int i=0;i<scopes.length();i++)scoped|="private.conversation".equals(scopes.optString(i));
        if(!scoped)throw new IllegalArgumentException("缺少私人会话范围");
        String key=PrivateSessionIdentity.key(endpoint,session.getString("issuer"),session.getString("subject"),type,session.getString("botId"));
        JSONObject value=new JSONObject(session.toString()).put("endpoint",endpoint).put("label",label==null||label.isBlank()?session.getString("botId"):label);
        updates.put(key,Settings.encrypt(value.toString()));
        SharedPreferences prefs=context.getSharedPreferences("ecosystem_sessions",0);
        String index=updates.getOrDefault("private-session-index",prefs.getString("private-session-index","[]"));
        JSONArray ids=new JSONArray(index);boolean found=false;for(int i=0;i<ids.length();i++)found|=key.equals(ids.optString(i));
        if(!found)ids.put(key);updates.put("private-session-index",ids.toString());
        return key;
    }
    /** Trusted Driver callback or explicit local import; no Hub URL or registration is implemented here. */
    public String putVerified(String origin,JSONObject session,String label) throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            Map<String,String> updates=new LinkedHashMap<>();String id=stage(context,origin,session,label,updates);
            SharedPreferences.Editor edit=sessions.edit();for(Map.Entry<String,String> item:updates.entrySet())edit.putString(item.getKey(),item.getValue());
            if(!edit.commit())throw new IllegalStateException("私人会话未保存");return id;
        }
    }
    public List<Entry> list() throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            JSONArray ids=new JSONArray(sessions.getString("private-session-index","[]"));List<Entry> result=new ArrayList<>();
            for(int i=0;i<ids.length();i++) {Entry value=read(ids.getString(i));if(value!=null)result.add(value);}return result;
        }
    }
    private Entry read(String id) throws Exception {
        String raw=sessions.getString(id,"");return raw.isEmpty()?null:new Entry(id,new JSONObject(Settings.decrypt(raw)));
    }
    public String selectedId(){
        String id=connection.getString("selected_private_session","");
        return sessions.getString(id,"").isEmpty()?"":id;
    }
    /** Remove local access only; original transcripts are retained. Removed entries cannot be revived by a frozen snapshot. */
    public void remove(String id) throws Exception {
        synchronized(EcosystemSessions.LOCK) { removeIds(java.util.Set.of(id)); }
    }
    public void removeSubject(String id) throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            Entry target=read(id);if(target==null)return;
            java.util.Set<String> ids=new java.util.HashSet<>();
            for(Entry entry:list())if(entry.issuer.equals(target.issuer)&&entry.subject.equals(target.subject)
                &&entry.principalType.equals(target.principalType))ids.add(entry.id);
            removeIds(ids);
        }
    }
    /** A service logout only affects the verified subject and chat origin in that service record. */
    public void removeForService(JSONObject service) throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            if(service==null) {String selected=selectedId();if(!selected.isEmpty())remove(selected);return;}
            String issuer=service.getString("issuer"),subject=service.getString("subject"),type=service.getString("principalType");
            String origin=service.getString("serviceOrigin");URI target=URI.create(origin);
            java.util.Set<String> ids=new java.util.HashSet<>();
            for(Entry entry:list()) {
                URI endpoint=URI.create(entry.endpoint);
                if(entry.issuer.equals(issuer)&&entry.subject.equals(subject)&&entry.principalType.equals(type)
                    &&java.util.Objects.equals(target.getScheme(),endpoint.getScheme())&&target.getHost().equalsIgnoreCase(endpoint.getHost())
                    &&target.getPort()==endpoint.getPort())ids.add(entry.id);
            }
            removeIds(ids);
        }
    }
    public void clearAll() throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            java.util.Set<String> ids=new java.util.HashSet<>();for(Entry entry:list())ids.add(entry.id);removeIds(ids);
        }
    }
    private void removeIds(java.util.Set<String> removed) throws Exception {
        JSONArray old=new JSONArray(sessions.getString("private-session-index","[]")),next=new JSONArray();
        SharedPreferences.Editor edit=sessions.edit();
        for(int i=0;i<old.length();i++){String id=old.getString(i);if(removed.contains(id))edit.remove(id);else next.put(id);}
        edit.putString("private-session-index",next.toString()).putString("private-directory-revision",java.util.UUID.randomUUID().toString());
        if(!edit.commit())throw new IllegalStateException("私人会话退出未保存");
        if(removed.contains(connection.getString("selected_private_session",""))) {
            // The removed catalog record is authoritative even if this secondary preference cleanup fails.
            connection.edit().remove("selected_private_session").remove("selected_private_session_value").commit();
        }
    }
    Entry selected() {
        synchronized(EcosystemSessions.LOCK) {
            String id=selectedId();if(id.isEmpty())return null;
            try {
                String frozen=connection.getString("selected_private_session_value","");
                Entry entry=frozen.isEmpty()?read(id):new Entry(id,new JSONObject(Settings.decrypt(frozen)));
                if(entry==null)throw new IllegalStateException();return entry;
            }
            catch(Exception failure){throw new IllegalStateException("私人会话不可读取，请重新认证或切回原主线");}
        }
    }
    public void select(String id) throws Exception {
        synchronized(EcosystemSessions.LOCK) {
            if(!id.isEmpty()){Entry entry=read(id);if(entry==null||!entry.available())throw new IllegalStateException("此私人会话需重新认证");}
            SharedPreferences.Editor edit=connection.edit().putString("selected_private_session",id);
            if(id.isEmpty())edit.remove("selected_private_session_value");else edit.putString("selected_private_session_value",sessions.getString(id,""));
            if(!edit.commit())throw new IllegalStateException("会话选择未保存");
        }
    }
    public boolean hasUpdatedSelection(String id) {
        return id.equals(selectedId())&&!sessions.getString(id,"").equals(connection.getString("selected_private_session_value",""));
    }
}
