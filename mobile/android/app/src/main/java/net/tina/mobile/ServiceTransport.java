package net.tina.mobile;

import org.json.JSONObject;
import java.util.concurrent.ConcurrentHashMap;

/** Explicitly installed, service-owned backend adapters; never accepts arbitrary URL destinations. */
public final class ServiceTransport {
    public interface Driver {
        /** Unsupported routes retain the existing World path instead of silently changing semantics. */
        default boolean supports(String method, String path) { return true; }
        JSONObject request(JSONObject serviceSession, String method, String path,
                           JSONObject body, JSONObject context, String operationId) throws Exception;
    }
    private static final ConcurrentHashMap<String, Driver> DRIVERS = new ConcurrentHashMap<>();
    private ServiceTransport() { }
    /** Call only from bundled trusted service code, not web content or model output. */
    public static void install(String serviceId, Driver driver) {
        if (serviceId == null || !serviceId.matches("[a-z][a-z0-9-]{0,63}"))
            throw new IllegalArgumentException("无效服务标识");
        if (driver == null) DRIVERS.remove(serviceId); else DRIVERS.put(serviceId, driver);
    }
    public static void installIfAbsent(String serviceId, Driver driver) {
        if (serviceId == null || !serviceId.matches("[a-z][a-z0-9-]{0,63}") || driver == null)
            throw new IllegalArgumentException("无效服务驱动");
        DRIVERS.putIfAbsent(serviceId, driver);
    }
    static Driver driver(String serviceId) { return DRIVERS.get(serviceId); }
}
