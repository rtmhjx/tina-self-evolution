package net.tina.mobile;

import android.app.Activity;
import org.json.JSONObject;
import java.util.UUID;

/** The native counterpart of a World panel context. IO methods are called off the UI thread. */
public final class ServiceFrontendHost {
    static { net.tina.mobile.starpost.StarpostDirectTransport.install(); }
    private final Activity activity;
    private final String serviceId;
    private final String instanceId=UUID.randomUUID().toString();
    private final EcosystemSessions sessions;
    private JSONObject scene=new JSONObject();
    public ServiceFrontendHost(Activity activity,String serviceId) {
        this.activity=activity;this.serviceId=serviceId;this.sessions=new EcosystemSessions(activity);
    }
    public Activity activity() { return activity; }
    public JSONObject session() { return sessions.session(serviceId); }
    public void saveSession(JSONObject value) { sessions.putSession(serviceId,value); }
    public void logout() { sessions.clearSession(serviceId); }
    public boolean signIn() { return EcosystemAuthentication.request(activity,java.util.List.of(serviceId)); }
    public synchronized void setScene(JSONObject value) {
        try { scene=value==null?new JSONObject():new JSONObject(value.toString()); }
        catch(Exception invalid) { throw new IllegalArgumentException("无效场景",invalid); }
    }
    public synchronized JSONObject context() throws Exception {
        return contextFor(session());
    }
    private synchronized JSONObject contextFor(JSONObject session) throws Exception {
        Settings settings=new Settings(activity);
        JSONObject result=new JSONObject(scene.toString()).put("serviceId",serviceId).put("instanceId",instanceId)
                .put("deviceId",settings.deviceId()).put("actorKind","human");
        if(session!=null) {
            result.put("issuer",session.optString("issuer", ""));result.put("subject",session.optString("subject", ""));
            if(session.has("botId")) result.put("botId",session.get("botId"));
        }
        return result;
    }
    public JSONObject request(String method,String path,JSONObject body) throws Exception {
        String operationId=UUID.randomUUID().toString();
        ServiceTransport.Driver driver=ServiceTransport.driver(serviceId);
        if(driver!=null && driver.supports(method,path)) {
            if(!sessions.isCurrentScope()) throw new IllegalStateException("服务账号已切换，请重新打开页面");
            EcosystemSessions.SessionSnapshot captured=sessions.inspectSession(serviceId);
            JSONObject saved=captured.session;
            if(saved==null) throw new IllegalStateException("请先登录此服务");
            // Capture the exact account and request context before handing off to trusted code.
            JSONObject result=driver.request(new JSONObject(saved.toString()),method,path,
                body==null?null:new JSONObject(body.toString()),contextFor(saved),operationId);
            if (!sessions.isCurrentScope() || !captured.revision.equals(sessions.inspectSession(serviceId).revision))
                throw new IllegalStateException("服务账号已切换，旧请求结果未显示");
            return result;
        }
        Settings settings=new Settings(activity);
        return EcosystemSessions.request(settings,"POST","/v1/ecosystem/invoke",new JSONObject()
                .put("serviceId",serviceId).put("method",method).put("path",path)
                .put("body",body==null?JSONObject.NULL:body).put("context",context())
                .put("operationId",operationId));
    }
}
