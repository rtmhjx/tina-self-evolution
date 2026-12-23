package net.coodock.auth;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Host-neutral login orchestration. Call driver methods off the UI thread. */
public final class AuthClient {
    public interface Driver {
        ProviderFlow begin(Map<String,Object> request) throws Exception;
        List<Map<String,Object>> complete(Object state, Map<String,Object> reply,
                                         Map<String,Object> request) throws Exception;
    }
    public interface SessionSink {
        /** Persist the complete batch atomically, or throw without replacing old sessions. */
        void save(List<Map<String,Object>> sessions) throws Exception;
    }
    public static final class AuthException extends Exception {
        public AuthException(String code) { super(code); }
    }
    public static final class ProviderFlow {
        public final Map<String,Object> publicFields;
        public final Object state;
        public ProviderFlow(Map<String,Object> publicFields, Object state) {
            this.publicFields=copyMap(publicFields); this.state=state;
        }
    }
    public static final class Flow {
        private final AuthClient owner;
        private final Driver driver;
        private final Object state;
        private final Map<String,Object> request;
        private final Map<String,Object> publicFields;
        private List<Map<String,Object>> receipt;
        private List<Map<String,Object>> pendingSessions;
        private volatile boolean cancelled;
        private Flow(AuthClient owner, Driver driver, ProviderFlow value, Map<String,Object> request) {
            this.owner=owner;
            this.driver=driver;this.state=value.state;this.request=copyMap(request);
            this.publicFields=copyMap(value.publicFields);
        }
        /** Contains only driver-supplied display/navigation fields, never private flow state. */
        public Map<String,Object> publicFields() { return copyMap(publicFields); }
        public String operationId() { return (String)request.get("operationId"); }
        public void cancel() { cancelled=true; }
    }
    private final Driver driver;
    private final SessionSink sink;
    public AuthClient(Driver driver, SessionSink sink) {
        if(sink==null)throw new IllegalArgumentException("Session sink required");
        this.driver=driver;this.sink=sink;
    }
    public boolean ready() { return driver!=null; }

    public Flow begin(List<String> serviceIds, Map<String,Object> options) throws Exception {
        if(!ready())throw new AuthException("AUTH_PROVIDER_PENDING");
        if(serviceIds==null||serviceIds.isEmpty())throw new AuthException("AUTH_SERVICE_REQUIRED");
        LinkedHashSet<String> requested=new LinkedHashSet<>();
        for(String id:serviceIds) { text(id,"AUTH_SERVICE_REQUIRED");requested.add(id); }
        Map<String,Object> request=copyMap(options);
        request.put("serviceIds",new ArrayList<>(requested));
        request.put("operationId",UUID.randomUUID().toString());
        ProviderFlow value=driver.begin(copyMap(request));
        if(value==null)throw new AuthException("AUTH_FLOW_REQUIRED");
        return new Flow(this,driver,value,request);
    }

    public List<Map<String,Object>> complete(Flow flow, Map<String,Object> reply) throws Exception {
        if(flow==null||flow.owner!=this)throw new AuthException("AUTH_FLOW_UNKNOWN");
        synchronized(flow) {
            if(flow.cancelled)throw new AuthException("AUTH_FLOW_CANCELLED");
            if(flow.receipt!=null)return copySessions(flow.receipt);
            List<Map<String,Object>> values=flow.pendingSessions!=null?flow.pendingSessions:
                driver.complete(flow.state,copyMap(reply),copyMap(flow.request));
            if(values==null||values.isEmpty())throw new AuthException("AUTH_NO_SESSION");
            List<Map<String,Object>> normalized=new ArrayList<>();
            LinkedHashSet<String> targets=new LinkedHashSet<>();
            for(Map<String,Object> value:values) {
                Map<String,Object> item=normalize(value);
                String id=(String)item.get("serviceId");
                if(!((List<?>)flow.request.get("serviceIds")).contains(id))throw new AuthException("AUTH_SERVICE_NOT_REQUESTED");
                // The mobile sink currently holds one active session per service.
                if(!targets.add(id))throw new AuthException("AUTH_DUPLICATE_SERVICE");
                normalized.add(item);
            }
            flow.pendingSessions=copySessions(normalized);
            if(flow.cancelled)throw new AuthException("AUTH_FLOW_CANCELLED");
            sink.save(copySessions(normalized));
            List<Map<String,Object>> receipt=copySessions(normalized);
            for(Map<String,Object> item:receipt)item.remove("credential");
            flow.receipt=receipt;
            flow.pendingSessions=null;
            return copySessions(receipt);
        }
    }

    private static Map<String,Object> normalize(Map<String,Object> value) throws Exception {
        if(value==null)throw new AuthException("AUTH_SESSION_REQUIRED");
        Map<String,Object> out=new LinkedHashMap<>();
        for(String key:List.of("serviceId","issuer","subject")) {
            text(value.get(key),"AUTH_"+key.toUpperCase()+"_REQUIRED");out.put(key,value.get(key));
        }
        if(!(value.get("credential") instanceof Map)||((Map<?,?>)value.get("credential")).isEmpty())
            throw new AuthException("AUTH_CREDENTIAL_REQUIRED");
        out.put("credential",copy(value.get("credential")));
        for(String key:List.of("providerId","serviceSubject","botId","installationId","displayName")) {
            if(value.containsKey(key)) { text(value.get(key),"AUTH_FIELD_INVALID");out.put(key,value.get(key)); }
        }
        if(value.containsKey("audience")) {
            Object audience=value.get("audience");
            if(audience instanceof String)text(audience,"AUTH_AUDIENCE_INVALID");
            else if(audience instanceof List&&!((List<?>)audience).isEmpty()) {
                for(Object target:(List<?>)audience)text(target,"AUTH_AUDIENCE_INVALID");
            } else throw new AuthException("AUTH_AUDIENCE_INVALID");
            out.put("audience",copy(audience));
        }
        if(value.containsKey("principalType")) {
            if(!List.of("human","bot").contains(value.get("principalType")))throw new AuthException("AUTH_PRINCIPAL_INVALID");
            out.put("principalType",value.get("principalType"));
        }
        if(value.containsKey("scopes")) {
            if(!(value.get("scopes") instanceof List))throw new AuthException("AUTH_SCOPES_INVALID");
            for(Object scope:(List<?>)value.get("scopes"))text(scope,"AUTH_SCOPES_INVALID");
            out.put("scopes",copy(value.get("scopes")));
        }
        if(value.containsKey("expiresAt")) {
            if(!(value.get("expiresAt") instanceof Number)||!Double.isFinite(((Number)value.get("expiresAt")).doubleValue())
                ||((Number)value.get("expiresAt")).longValue()<=System.currentTimeMillis())throw new AuthException("AUTH_SESSION_EXPIRED");
            out.put("expiresAt",value.get("expiresAt"));
        }
        return out;
    }
    private static void text(Object value,String error) throws AuthException {
        if(!(value instanceof String)||((String)value).trim().isEmpty())throw new AuthException(error);
    }
    private static List<Map<String,Object>> copySessions(List<Map<String,Object>> values) {
        List<Map<String,Object>> out=new ArrayList<>();for(Map<String,Object> item:values)out.add(copyMap(item));return out;
    }
    private static Map<String,Object> copyMap(Map<String,Object> value) {
        if(value==null)return new LinkedHashMap<>();
        Map<String,Object> result=new LinkedHashMap<>();for(Map.Entry<String,Object> item:value.entrySet())result.put(item.getKey(),copy(item.getValue()));return result;
    }
    private static Object copy(Object value) {
        if(value instanceof Map) {
            Map<String,Object> result=new LinkedHashMap<>();
            for(Map.Entry<?,?> item:((Map<?,?>)value).entrySet()) {
                if(!(item.getKey() instanceof String))throw new IllegalArgumentException("JSON object keys must be strings");
                result.put((String)item.getKey(),copy(item.getValue()));
            }
            return result;
        }
        if(value instanceof List) { List<Object> result=new ArrayList<>();for(Object item:(List<?>)value)result.add(copy(item));return result; }
        if(value==null||value instanceof String||value instanceof Boolean||value instanceof Number)return value;
        throw new IllegalArgumentException("Only JSON values may cross the auth port");
    }
}
