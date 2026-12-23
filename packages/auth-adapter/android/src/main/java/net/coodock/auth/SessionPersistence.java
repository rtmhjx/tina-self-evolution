package net.coodock.auth;

import java.util.LinkedHashMap;
import java.util.Map;

/** Apply a prepared credential batch and restore the old cache after a failed commit. */
public final class SessionPersistence {
    public interface Store {
        String read(String key);
        boolean commit(Map<String,String> updates);
    }
    private SessionPersistence() { }
    public static void commit(Store store,Map<String,String> updates) {
        Map<String,String> previous=new LinkedHashMap<>();
        for(String key:updates.keySet())previous.put(key,store.read(key));
        if(store.commit(new LinkedHashMap<>(updates)))return;
        if(!store.commit(previous))throw new IllegalStateException("AUTH_STORAGE_ROLLBACK_FAILED");
        throw new IllegalStateException("AUTH_STORAGE_WRITE_FAILED_RESTORED");
    }
    public static String selectedScope(String target,String remoteEndpoint,String localEndpoint,String checkpointEndpoint) {
        if(target==null||"remote_main".equals(target))return remoteEndpoint==null?"standalone":remoteEndpoint;
        return "checkpoint".equals(target)?checkpointEndpoint:localEndpoint;
    }
}
