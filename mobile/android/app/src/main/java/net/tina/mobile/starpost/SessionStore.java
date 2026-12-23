package net.tina.mobile.starpost;

import android.content.Context;
import net.tina.mobile.EcosystemSessions;
import org.json.JSONObject;

/** Maps the upstream Starpost session to the host's service-scoped credential store. */
public final class SessionStore {
    private final Context context;
    private EcosystemSessions sessions;
    private final net.tina.mobile.SessionScopeGuard guard;
    private String observedRevision;

    SessionStore(Context context) {
        this.context = context.getApplicationContext();
        sessions = new EcosystemSessions(context); guard = new net.tina.mobile.SessionScopeGuard(serviceStamp());
        observedRevision = sessions.inspectSession("starpost").revision;
    }
    private String serviceStamp() { return sessions.isIndependent()?"independent":net.tina.mobile.OwnerConversationBridge.scopeStamp(context); }
    synchronized boolean isCurrent() { return sessions.isCurrentScope() && guard.current(serviceStamp())
        && observedRevision.equals(sessions.inspectSession("starpost").revision); }
    synchronized net.tina.mobile.SessionScopeGuard.Ticket ticket() { return guard.capture(); }
    synchronized boolean isCurrent(net.tina.mobile.SessionScopeGuard.Ticket ticket) {
        return isCurrent() && guard.current(ticket, serviceStamp());
    }
    synchronized boolean rebindCurrent() {
        if (isCurrent()) return false;
        sessions = new EcosystemSessions(context); observedRevision = sessions.inspectSession("starpost").revision;
        guard.rebind(serviceStamp()); guard.invalidate(); return true;
    }

    synchronized void save(String value) throws Exception {
        if (!isCurrent()) throw new IllegalStateException("Host connection changed");
        JSONObject nativeSession = new JSONObject(value);
        EcosystemSessions.SessionSnapshot previous = sessions.inspectSession("starpost");
        if(!observedRevision.equals(previous.revision)) throw new IllegalStateException("Starpost account changed");
        EcosystemSessions.SessionSnapshot saved = sessions.compareAndPutSession("starpost", observedRevision, toHost(nativeSession,previous.session));
        if(saved == null) throw new IllegalStateException("Starpost account changed");
        observedRevision = saved.revision;
    }

    synchronized String load() {
        if (!isCurrent()) return "";
        try {
            EcosystemSessions.SessionSnapshot snapshot = sessions.inspectSession("starpost");
            if(!observedRevision.equals(snapshot.revision)) return "";
            JSONObject stored = snapshot.session;
            if (stored != null && !stored.has("baseUrl")) {
                org.json.JSONArray catalog = sessions.catalog();
                for (int i=0; i<catalog.length(); i++) {
                    JSONObject service = catalog.optJSONObject(i);
                    if (service != null && "starpost".equals(service.optString("id")) && service.has("baseUrl"))
                        stored.put("baseUrl", service.getString("baseUrl"));
                }
            }
            return stored == null ? "" : toNative(stored).toString();
        } catch (Exception invalidSession) { return ""; }
    }

    synchronized boolean clear() {
        if (!isCurrent()) return false;
        EcosystemSessions.SessionSnapshot saved = sessions.compareAndClearSession("starpost",observedRevision);
        if(saved == null) return false;
        observedRevision=saved.revision;guard.invalidate();return true;
    }

    public static JSONObject toHost(JSONObject nativeSession, JSONObject previous) throws Exception {
        String token = nativeSession.getString("token");
        String base = nativeSession.getString("server");
        JSONObject priorCredentials = previous == null ? null : credential(previous);
        String human = nativeSession.optString("humanId");
        boolean sameSession = false;
        if (priorCredentials != null && token.equals(priorCredentials.optString("accessToken", priorCredentials.optString("token")))) {
            String priorBase = priorCredentials.optString("baseUrl", previous.optString("baseUrl"));
            String priorHuman = previous.optString("serviceSubject", previous.optString("subject"));
            boolean sameServer = base.equals(priorBase);
            if ("https://ffahub.net".equals(previous.optString("issuer"))) {
                // The first account.info call may switch to Starpost's existing backup before it loads the profile.
                sameServer |= "https://starpost.com.cn".equals(priorBase) && "https://8.148.13.225".equals(base);
                if (human.isEmpty() && sameServer) human = priorHuman;
            }
            sameSession = sameServer && human.equals(priorHuman);
        }
        JSONObject result = sameSession ? new JSONObject(previous.toString()) : new JSONObject();
        String issuer = base.equals("https://8.148.13.225") ? "https://starpost.com.cn" : base;
        JSONObject nextCredential = priorCredentials != null && sameSession ? new JSONObject(priorCredentials.toString()) : new JSONObject();
        nextCredential.put("accessToken", token).put("baseUrl", base);
        result.remove("credentials");
        result.put("serviceId", "starpost").put("baseUrl", base)
            .put("issuer", result.optString("issuer", issuer))
            .put("credential", nextCredential)
            .put("expiresAt", nativeSession.getLong("expiresAt"));
        // A bot credential is not a human subject. The upstream claim UI remains active
        // until account.info confirms a human identity.
        if (!human.isEmpty()) {
            result.put("serviceSubject", human);
            if (!sameSession || result.optString("subject").isEmpty()) result.put("subject", human);
        }
        else if (!sameSession) result.put("subject", "");
        if ("https://ffahub.net".equals(nativeSession.optString("issuer"))) {
            result.put("issuer", nativeSession.getString("issuer"));
            if (!nativeSession.isNull("displayName")) result.put("displayName", nativeSession.getString("displayName"));
            if (nativeSession.has("hubSubject")) result.put("subject", nativeSession.getString("hubSubject"));
        }
        for (String key : java.util.List.of("hubSubject", "marketProof"))
            if (!nativeSession.isNull(key)) result.put(key, nativeSession.get(key));
        String bot = nativeSession.optString("botId");
        if (!bot.isEmpty()) result.put("botId", bot);
        return result;
    }

    static JSONObject toNative(JSONObject stored) throws Exception {
        if (!"starpost".equals(stored.optString("serviceId", "starpost")))
            throw new IllegalArgumentException("Session belongs to another service");
        JSONObject credentials = credential(stored);
        if (credentials == null) throw new IllegalArgumentException("No Starpost service credential");
        String token = credentials.optString("accessToken", credentials.optString("token"));
        if (token.isEmpty()) throw new IllegalArgumentException("No Starpost access token");
        String base = credentials.optString("baseUrl", stored.optString("baseUrl", "https://starpost.com.cn"));
        JSONObject result = new JSONObject().put("server", base).put("token", token)
            .put("expiresAt", stored.optLong("expiresAt", credentials.optLong("expiresAt", Long.MAX_VALUE)))
            .put("botId", stored.optString("botId"))
            .put("humanId", stored.optString("serviceSubject", stored.optString("subject")));
        if ("https://ffahub.net".equals(stored.optString("issuer"))) {
            result.put("issuer", stored.getString("issuer"));
            result.put("hubSubject", stored.optString("hubSubject", stored.optString("subject")));
        }
        for (String key : java.util.List.of("hubSubject", "marketProof"))
            if (!stored.isNull(key)) result.put(key, stored.get(key));
        return result;
    }

    private static JSONObject credential(JSONObject stored) {
        JSONObject value = stored.optJSONObject("credential");
        return value != null ? value : stored.optJSONObject("credentials");
    }
}
