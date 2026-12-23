package net.tina.mobile;

import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Per-connection routing with automatic Wi-Fi LAN / Public Domain switching:
 * - Uses connection.transportEndpoint() (LAN when verified on same Wi-Fi, else WAN domain).
 * - LocalStore always keys by connection.endpoint so cursors and outbox resume seamlessly across switches.
 */
final class CooHttp {
    private CooHttp() { }

    static HttpURLConnection open(Settings.Connection connection, String path) throws IOException {
        if (connection != null && connection.publicRelay) throw new IOException("Direct World route unavailable through public relay");
        return openBase(connection != null ? connection.transportEndpoint() : null, connection != null ? connection.socksProxyPort : 0, path);
    }

    static HttpURLConnection openBase(String baseEndpoint, int socksProxyPort, String path) throws IOException {
        if (baseEndpoint == null || baseEndpoint.isEmpty() || path == null || !path.startsWith("/") || path.startsWith("//")
                || path.indexOf('\\') >= 0 || path.indexOf('\r') >= 0 || path.indexOf('\n') >= 0)
            throw new IOException("Invalid Coo request path");
        try {
            URI base = new URI(baseEndpoint);
            URI target = new URI(baseEndpoint + path);
            if ((!"http".equals(base.getScheme()) && !"https".equals(base.getScheme()))
                    || base.getHost() == null || base.getUserInfo() != null
                    || !base.getScheme().equals(target.getScheme()) || !base.getHost().equalsIgnoreCase(target.getHost())
                    || base.getPort() != target.getPort() || target.getUserInfo() != null)
                throw new IOException("Coo destination changed");
            URL url = target.toURL();
            HttpURLConnection request = (HttpURLConnection) (socksProxyPort == 0
                    ? url.openConnection()
                    : url.openConnection(new Proxy(Proxy.Type.SOCKS, new InetSocketAddress("127.0.0.1", socksProxyPort))));
            // Bearer credentials must not follow a redirect to a different destination.
            request.setInstanceFollowRedirects(false);
            return request;
        } catch (java.net.URISyntaxException error) {
            throw new IOException("Invalid Coo destination", error);
        }
    }

    /** v87 streaming TTS: same-origin GET with Bearer, bounded timeouts, no redirects, no body. */
    static HttpURLConnection openMediaStream(Settings.Connection connection, String path, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        HttpURLConnection request = open(connection, path);
        try {
            request.setRequestMethod("GET");
            request.setConnectTimeout(connectTimeoutMs);
            request.setReadTimeout(readTimeoutMs);
            request.setInstanceFollowRedirects(false);
            request.setRequestProperty("Authorization", "Bearer " + connection.token());
            request.setRequestProperty("Accept", "audio/L16, audio/mp4, application/octet-stream");
            return request;
        } catch (Exception failure) {
            try { request.disconnect(); } catch (Exception ignored) { }
            throw new IOException("Coo stream request unavailable", failure);
        }
    }

    /** Probes the configured LAN address when on Wi-Fi; verifies protocol & server_id before switching. */
    static boolean probeLan(Settings settings, LocalStore store) {
        String lan = settings.lanEndpoint();
        String wan = settings.remoteEndpoint();
        if (settings.hasPublicRelay() || lan.isEmpty() || wan.isEmpty() || !"remote_main".equals(settings.mainTarget())) {
            Settings.setLanReachable(false);
            return false;
        }
        HttpURLConnection conn = null;
        try {
            String token = settings.remoteToken();
            conn = openBase(lan, 0, "/v1/health");
            conn.setConnectTimeout(1200);
            conn.setReadTimeout(1500);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (conn.getResponseCode() != 200) {
                Settings.setLanReachable(false);
                return false;
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[1024];
                int n;
                while ((n = in.read(buf)) >= 0 && out.size() < 16384) out.write(buf, 0, n);
            }
            JSONObject health = new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
            if (!health.optBoolean("ok") || !"tina-mobile/1".equals(health.optString("protocol"))) {
                Settings.setLanReachable(false);
                return false;
            }
            String serverId = health.optString("server_id", "");
            String expectedServer = store.currentCooServer(wan);
            if (!expectedServer.isEmpty() && !expectedServer.equals(serverId)) {
                Settings.setLanReachable(false);
                return false;
            }
            Settings.setLanReachable(true);
            return true;
        } catch (Exception unreachable) {
            Settings.setLanReachable(false);
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
