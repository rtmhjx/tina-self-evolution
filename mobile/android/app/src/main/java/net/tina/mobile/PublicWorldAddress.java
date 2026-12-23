package net.tina.mobile;

import java.net.URI;
import java.util.Locale;

/** Addresses for independently operated public World pages. */
final class PublicWorldAddress {
    private PublicWorldAddress() { }

    static URI parse(String value) {
        try {
            URI uri = new URI(value == null ? "" : value.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                    || uri.getRawUserInfo() != null || uri.getPort() == 0 || uri.getPort() > 65535) {
                throw new IllegalArgumentException();
            }
            return uri;
        } catch (Exception error) {
            throw new IllegalArgumentException("请输入有效的 HTTPS 网页地址");
        }
    }

    static boolean sameOrigin(URI original, URI candidate) {
        return original != null && candidate != null && "https".equalsIgnoreCase(candidate.getScheme())
                && candidate.getRawUserInfo() == null && candidate.getHost() != null
                && original.getHost().toLowerCase(Locale.ROOT).equals(candidate.getHost().toLowerCase(Locale.ROOT))
                && port(original) == port(candidate);
    }

    /** The Starpost client documents this HTTPS IP as its connectivity fallback; htina.top falls back to 8.137.59.209/welcome. */
    static URI starpostFallback(URI original, URI failed) {
        if (original == null || failed == null || !sameOrigin(original, failed)) return null;
        if ("htina.top".equalsIgnoreCase(original.getHost()) && rootPage(original) && rootPage(failed)) {
            return URI.create("https://8.137.59.209/welcome");
        }
        if (!"starpost.com.cn".equalsIgnoreCase(original.getHost()) || port(original) != 443
                || original.getRawQuery() != null || failed.getRawQuery() != null
                || original.getRawFragment() != null || failed.getRawFragment() != null) return null;
        if (rootPage(original) && rootPage(failed)) return URI.create("https://8.148.13.225/");
        if ("/app/owner".equals(original.getRawPath()) && "/app/owner".equals(failed.getRawPath()))
            return URI.create("https://8.148.13.225/app/owner");
        return null;
    }

    private static boolean rootPage(URI uri) {
        String path = uri.getRawPath();
        return (path == null || path.isEmpty() || "/".equals(path))
                && uri.getRawQuery() == null && uri.getRawFragment() == null;
    }

    private static int port(URI uri) { return uri.getPort() < 0 ? 443 : uri.getPort(); }
}
