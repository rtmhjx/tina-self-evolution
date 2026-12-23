package net.tina.selfevolution.coolink;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Isolated native OTA update bridge for CooLink MVP.
 *
 * Enforces:
 *  - HTTPS-only manifest and APK downloads (loopback HTTP allowed solely for local tests).
 *  - Same-origin APK download URL relative to the configured OTA base URL.
 *  - Disabled HTTP redirects (`setInstanceFollowRedirects(false)`).
 *  - Streaming SHA-256 verification and optional exact size check before launching the installer.
 *  - Immediate deletion of temporary/corrupted APK files on any mismatch or error.
 */
final class OtaBridge {
  private static final int CONNECT_TIMEOUT_MS = 10_000;
  private static final int READ_TIMEOUT_MS = 30_000;
  private static final int MAX_MANIFEST_BYTES = 256 * 1024;
  private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;
  private static final Pattern SHA256_HEX = Pattern.compile("^[a-f0-9]{64}$");
  private static final Pattern SAFE_APK_NAME = Pattern.compile("^[A-Za-z0-9._-]+\\.apk$");

  private final Context app;
  private final ExecutorService net = Executors.newSingleThreadExecutor();
  private final boolean enabled;
  private final String defaultBaseUrl;

  OtaBridge(Context app) {
    this.app = app;
    JSONObject cfg = loadBundledConfig(app);
    this.enabled = !"none".equalsIgnoreCase(cfg.optString("channel", "public"));
    this.defaultBaseUrl = cfg.optString("baseUrl", "").trim();
  }

  private static JSONObject loadBundledConfig(Context app) {
    try (InputStream in = app.getAssets().open("ota-config.json")) {
      String raw = readBoundedText(in, 8192);
      return raw.isEmpty() ? new JSONObject() : new JSONObject(raw);
    } catch (IOException | JSONException ignored) {
      return new JSONObject();
    }
  }

  JSONObject info() throws JSONException {
    PackageInfo pi = packageInfo();
    long versionCode = pi == null ? 0L : pi.getLongVersionCode();
    String versionName = pi == null || pi.versionName == null ? "0.0.0" : pi.versionName;
    boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
      || app.getPackageManager().canRequestPackageInstalls();
    return new JSONObject()
      .put("enabled", enabled)
      .put("packageName", app.getPackageName())
      .put("versionCode", versionCode)
      .put("versionName", versionName)
      .put("defaultBaseUrl", defaultBaseUrl)
      .put("canRequestInstall", canInstall);
  }

  void check(JSONObject params, Host.Answer answer, java.util.function.Consumer<Exception> onError) {
    net.execute(() -> {
      try {
        if (!enabled) throw new IOException("OTA updates are disabled in this build");
        String baseUrl = params.optString("baseUrl", defaultBaseUrl).trim();
        String manifestUrl = params.optString("manifestUrl", "").trim();
        URI base = validateEndpoint(baseUrl, false);
        if (manifestUrl.isEmpty()) {
          String baseStr = base.toString();
          manifestUrl = baseStr.toLowerCase(Locale.ROOT).endsWith(".json")
            ? baseStr
            : (baseStr.endsWith("/") ? baseStr + "latest.json" : baseStr + "/latest.json");
        }
        URI manifestUri = validateEndpoint(manifestUrl, false);
        if (!sameOrigin(base, manifestUri)) {
          throw new IOException("OTA manifest URL must match OTA base origin");
        }
        String body = fetchText(manifestUri);
        JSONObject manifest = new JSONObject(body);
        answer.to(new JSONObject().put("ok", true).put("manifest", manifest));
      } catch (Exception e) {
        onError.accept(e);
      }
    });
  }

  void install(JSONObject params, Host.Answer answer, java.util.function.Consumer<Exception> onError) {
    net.execute(() -> {
      File tmp = null;
      try {
        if (!enabled) throw new IOException("OTA updates are disabled in this build");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !app.getPackageManager().canRequestPackageInstalls()) {
          Intent perm = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + app.getPackageName()))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
          app.startActivity(perm);
          answer.to(new JSONObject().put("ok", false).put("needsPermission", true));
          return;
        }

        URI base = validateEndpoint(params.getString("baseUrl"), false);
        URI apkUri = validateEndpoint(params.getString("apkUrl"), false);
        if (!sameOrigin(base, apkUri)) {
          throw new IOException("APK download URL must match OTA base origin");
        }
        String expectedSha = params.getString("sha256").trim().toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(expectedSha).matches()) {
          throw new IOException("Invalid expected SHA-256");
        }
        long expectedSize = params.optLong("size", -1L);
        if (expectedSize > MAX_APK_BYTES) {
          throw new IOException("APK size exceeds limit");
        }
        int versionCode = params.optInt("versionCode", 0);
        String fileName = "coolink-update-" + (versionCode > 0 ? versionCode : "latest") + ".apk";
        if (!SAFE_APK_NAME.matcher(fileName).matches()) {
          throw new IOException("Unsafe APK filename");
        }

        File dir = OtaFileProvider.otaDir(app);
        if (!dir.exists() && !dir.mkdirs()) {
          throw new IOException("Cannot create OTA cache directory");
        }
        tmp = new File(dir, fileName + ".tmp");
        File target = new File(dir, fileName);
        if (tmp.exists()) tmp.delete();

        String actualSha = downloadAndHash(apkUri, tmp, expectedSize);
        if (!expectedSha.equals(actualSha)) {
          tmp.delete();
          throw new IOException("APK SHA-256 mismatch");
        }
        if (target.exists()) target.delete();
        if (!tmp.renameTo(target)) {
          throw new IOException("Cannot finalize downloaded APK");
        }
        tmp = null;

        Uri contentUri = OtaFileProvider.uriForFile(app, target);
        Intent install = new Intent(Intent.ACTION_VIEW)
          .setDataAndType(contentUri, "application/vnd.android.package-archive")
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        app.startActivity(install);
        answer.to(new JSONObject().put("ok", true).put("sha256", actualSha).put("bytes", target.length()));
      } catch (Exception e) {
        if (tmp != null && tmp.exists()) tmp.delete();
        onError.accept(e);
      }
    });
  }

  private static String fetchText(URI uri) throws IOException {
    HttpURLConnection conn = (HttpURLConnection) uri.toURL().openConnection();
    try {
      conn.setRequestMethod("GET");
      conn.setInstanceFollowRedirects(false);
      conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
      conn.setReadTimeout(READ_TIMEOUT_MS);
      conn.setRequestProperty("Accept", "application/json");
      conn.setRequestProperty("Cache-Control", "no-store");
      int status = conn.getResponseCode();
      if (status < 200 || status >= 300) {
        throw new IOException("OTA manifest HTTP " + status);
      }
      try (InputStream in = conn.getInputStream()) {
        return readBoundedText(in, MAX_MANIFEST_BYTES);
      }
    } finally {
      conn.disconnect();
    }
  }

  private static String downloadAndHash(URI uri, File dest, long expectedSize) throws IOException, NoSuchAlgorithmException {
    HttpURLConnection conn = (HttpURLConnection) uri.toURL().openConnection();
    try {
      conn.setRequestMethod("GET");
      conn.setInstanceFollowRedirects(false);
      conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
      conn.setReadTimeout(READ_TIMEOUT_MS);
      conn.setRequestProperty("Accept", "application/vnd.android.package-archive");
      conn.setRequestProperty("Cache-Control", "no-store");
      int status = conn.getResponseCode();
      if (status < 200 || status >= 300) {
        throw new IOException("APK download HTTP " + status);
      }
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      long total = 0L;
      try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(dest)) {
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = in.read(buf)) >= 0) {
          total += n;
          if (total > MAX_APK_BYTES) throw new IOException("APK exceeds 200 MiB limit");
          digest.update(buf, 0, n);
          out.write(buf, 0, n);
        }
        out.getFD().sync();
      }
      if (total <= 0L) throw new IOException("Downloaded APK is empty");
      if (expectedSize > 0L && total != expectedSize) {
        throw new IOException("APK size mismatch");
      }
      return toHex(digest.digest());
    } finally {
      conn.disconnect();
    }
  }

  private static URI validateEndpoint(String raw, boolean allowHttpLocalhost) throws IOException {
    URI uri = URI.create(String.valueOf(raw).trim());
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    String host = uri.getHost();
    if (host == null || uri.getUserInfo() != null) throw new IOException("Invalid OTA URL");
    boolean loopback = "127.0.0.1".equals(host) || "localhost".equals(host) || "::1".equals(host) || "[::1]".equals(host);
    if (!"https".equals(scheme) && !(allowHttpLocalhost && "http".equals(scheme) && loopback)) {
      throw new IOException("OTA requires HTTPS");
    }
    return uri;
  }

  private static boolean sameOrigin(URI a, URI b) {
    if (a == null || b == null) return false;
    if (!a.getScheme().equalsIgnoreCase(b.getScheme())) return false;
    if (!a.getHost().equalsIgnoreCase(b.getHost())) return false;
    return effectivePort(a) == effectivePort(b);
  }

  private static int effectivePort(URI uri) {
    if (uri.getPort() > 0) return uri.getPort();
    return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
  }

  private static String readBoundedText(InputStream in, int maxBytes) throws IOException {
    try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      byte[] buf = new byte[4096];
      int n;
      while ((n = input.read(buf)) >= 0) {
        if (out.size() + n > maxBytes) throw new IOException("Response exceeds limit");
        out.write(buf, 0, n);
      }
      return out.toString(StandardCharsets.UTF_8.name());
    }
  }

  private static String toHex(byte[] bytes) {
    char[] out = new char[bytes.length * 2];
    char[] hex = "0123456789abcdef".toCharArray();
    for (int i = 0; i < bytes.length; i++) {
      int v = bytes[i] & 0xFF;
      out[i * 2] = hex[v >>> 4];
      out[i * 2 + 1] = hex[v & 0x0F];
    }
    return new String(out);
  }

  private PackageInfo packageInfo() {
    try {
      return app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
    } catch (PackageManager.NameNotFoundException e) {
      return null; }
  }
}
