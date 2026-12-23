import net.coodock.auth.AuthClient;
import net.coodock.auth.SessionPersistence;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.LinkedHashMap;

public final class AuthClientCheck {
    static int checks;
    static void check(boolean value) { checks++;if(!value)throw new AssertionError("check "+checks); }
    static void fails(String code, Action action) throws Exception {
        checks++;try { action.run();throw new AssertionError("Expected "+code); }
        catch(AuthClient.AuthException e) { if(!e.getMessage().equals(code))throw e; }
    }
    interface Action { void run() throws Exception; }
    static Map<String,Object> session(String service) {
        return new LinkedHashMap<>(Map.of("serviceId",service,"issuer","https://hub.example.invalid","subject","bot-one",
            "principalType","bot","botId","bot-one","installationId","install-one","audience",service,
            "scopes",List.of("messages.read"),"credential",Map.of("accessToken","synthetic-only")));
    }
    public static void main(String[] args) throws Exception {
        List<List<Map<String,Object>>> saved=new ArrayList<>();
        List<Map<String,Object>> requests=new ArrayList<>();
        int[] completed={0};boolean[] failStore={false};List<Map<String,Object>> result=new ArrayList<>();result.add(session("custom-service"));
        AuthClient.Driver driver=new AuthClient.Driver() {
            public AuthClient.ProviderFlow begin(Map<String,Object> request) {
                requests.add(request);return new AuthClient.ProviderFlow(Map.of("authorizationUrl","https://hub.example.invalid/login"),"private-state");
            }
            public List<Map<String,Object>> complete(Object state,Map<String,Object> reply,Map<String,Object> request) {
                check(state.equals("private-state"));check(request.get("operationId").equals(requests.get(requests.size()-1).get("operationId")));
                completed[0]++;return result;
            }
        };
        AuthClient client=new AuthClient(driver,sessions->{if(failStore[0])throw new IllegalStateException("disk failed");saved.add(sessions);});
        AuthClient pending=new AuthClient(null,sessions->{});
        check(!pending.ready());fails("AUTH_PROVIDER_PENDING",()->pending.begin(List.of("custom-service"),Map.of()));
        AuthClient.Flow flow=client.begin(List.of("custom-service"),Map.of());
        check(!flow.publicFields().containsValue("private-state"));
        List<Map<String,Object>> receipt=client.complete(flow,Map.of("code","synthetic"));
        check(saved.size()==1);check(saved.get(0).get(0).get("credential")!=null);
        check(!receipt.get(0).containsKey("credential"));check(receipt.get(0).get("installationId").equals("install-one"));
        check(receipt.get(0).get("principalType").equals("bot"));
        result.get(0).put("audience",List.of("custom-service"));
        receipt.get(0).put("subject","tampered");
        check(client.complete(flow,Map.of()).get(0).get("subject").equals("bot-one"));check(completed[0]==1);
        AuthClient otherClient=new AuthClient(driver,sessions->{});
        fails("AUTH_FLOW_UNKNOWN",()->otherClient.complete(flow,Map.of()));
        AuthClient.Flow invalid=client.begin(List.of("custom-service"),Map.of());
        result.add(session("other-service"));
        fails("AUTH_SERVICE_NOT_REQUESTED",()->client.complete(invalid,Map.of()));check(saved.size()==1);result.remove(1);
        result.add(session("custom-service"));fails("AUTH_DUPLICATE_SERVICE",()->client.complete(invalid,Map.of()));result.remove(1);
        result.get(0).put("expiresAt",1L);fails("AUTH_SESSION_EXPIRED",()->client.complete(invalid,Map.of()));result.get(0).remove("expiresAt");
        failStore[0]=true;
        try { client.complete(invalid,Map.of());throw new AssertionError("store must fail"); }
        catch(IllegalStateException expected) { check(saved.size()==1); }
        int callsBeforeRetry=completed[0];
        failStore[0]=false;client.complete(invalid,Map.of());check(saved.size()==2);check(completed[0]==callsBeforeRetry);
        AuthClient.Flow cancelled=client.begin(List.of("custom-service"),Map.of());cancelled.cancel();
        fails("AUTH_FLOW_CANCELLED",()->client.complete(cancelled,Map.of()));check(saved.size()==2);
        check(SessionPersistence.selectedScope("remote_main","profile-one","local-profile","checkpoint-profile").equals("profile-one"));
        check(!SessionPersistence.selectedScope("local_main","profile-one","local-profile","checkpoint-profile").equals("profile-one"));
        check(!SessionPersistence.selectedScope("local_main",null,"local-profile","checkpoint-profile").equals(
            SessionPersistence.selectedScope("checkpoint",null,"local-profile","checkpoint-profile")));
        Map<String,String> data=new LinkedHashMap<>(Map.of("session","old","handoff","pending"));
        int[] writes={0};
        SessionPersistence.Store storage=new SessionPersistence.Store() {
            public String read(String key) { return data.get(key); }
            public boolean commit(Map<String,String> updates) {
                updates.forEach((key,value)->{if(value==null)data.remove(key);else data.put(key,value);});
                return ++writes[0]!=1; // Simulate SharedPreferences changing cache before returning false.
            }
        };
        Map<String,String> update=new LinkedHashMap<>();update.put("session","new");update.put("handoff",null);update.put("extra","new");
        try { SessionPersistence.commit(storage,update);throw new AssertionError("disk failure required"); }
        catch(IllegalStateException expected) { check(expected.getMessage().equals("AUTH_STORAGE_WRITE_FAILED_RESTORED")); }
        check(data.equals(Map.of("session","old","handoff","pending")));
        SessionPersistence.commit(storage,update);check(data.equals(Map.of("session","new","extra","new")));
        System.out.println("AuthClient checks passed: "+checks);
    }
}
