package net.tina.mobile;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

/** Pure routing rules. Social membership and the selected social Bot never select a control channel. */
public final class OwnerConversationRoute {
    private OwnerConversationRoute() { }
    public enum Destination { SOCIAL, OWNER, UNPAIRED }
    public static String server(String value) {
        try {
            URI uri = URI.create(value);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null
                    || uri.getQuery() != null || uri.getFragment() != null || !(uri.getPath().isEmpty() || "/".equals(uri.getPath())))
                throw new IllegalArgumentException("Invalid Starpost origin");
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if ("8.148.13.225".equals(host) && (uri.getPort() == -1 || uri.getPort() == 443)) host = "starpost.com.cn";
            return "https://" + host + (uri.getPort() == -1 || uri.getPort() == 443 ? "" : ":" + uri.getPort());
        } catch (RuntimeException invalid) { throw new IllegalArgumentException("Invalid Starpost origin", invalid); }
    }
    public static String identity(String server, String human, String bot) {
        if (human == null || human.isEmpty() || bot == null || bot.isEmpty()) throw new IllegalArgumentException("Human and Bot required");
        return part(server(server)) + part(human) + part(bot);
    }
    public static String stamp(String target, String endpoint, String credential) {
        return hash(part(target) + part(endpoint) + part(credential));
    }
    public static Destination resolve(String kind, String selectedIdentity, String boundIdentity, String savedProfile, String currentProfile) {
        if (!"owner".equals(kind)) return Destination.SOCIAL;
        return selectedIdentity != null && selectedIdentity.equals(boundIdentity) && savedProfile != null
                && !savedProfile.isEmpty() && savedProfile.equals(currentProfile) ? Destination.OWNER : Destination.UNPAIRED;
    }
    private static String part(String value) { return value.length() + ":" + value; }
    private static String hash(String value) {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder(); for (byte item : bytes) out.append(String.format(Locale.ROOT, "%02x", item & 255));
            return out.toString();
        } catch (Exception impossible) { throw new IllegalStateException(impossible); }
    }
}
