package net.tina.selfevolution.coolink;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Isolated native bridge for FFA Hub HTTPS requests and session persistence.
 *
 * Keeps FFA Hub authentication completely separate from Cortico Link tokens and WebView localStorage,
 * bypasses browser CORS restrictions from `http://coolink.localhost`, and blocks cleartext requests
 * to any non-loopback Hub host.
 */
final class FfaBridge {
  private static final String PREFS = "coolink_ffa_auth";
  private static final String KEY_RECORD = "record_json";
  private static final int CONNECT_TIMEOUT_MS = 10_000;
  private static final int READ_TIMEOUT_MS = 15_000;
  private static final int MAX_RESPONSE_BYTES = 256 * 1024;

  private final SharedPreferences prefs;
  private final ExecutorService net = Executors.newSingleThreadExecutor();

  FfaBridge(Context app) {
    this.prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
  }

  JSONObject load() throws JSONException {
    String raw = prefs.getString(KEY_RECORD, null);
    return raw == null || raw.isEmpty() ? null : new JSONObject(raw);
  }

  void save(JSONObject record) {
    if (record == null || record == JSONObject.NULL) {
      prefs.edit().remove(KEY_RECORD).apply();
    } else {
      prefs.edit().putString(KEY_RECORD, record.toString()).apply();
    }
  }

  void post(JSONObject params, Host.Answer answer, java.util.function.Consumer<Exception> onError) {
    net.execute(() -> {
      try {
        String url = params.getString("url");
        JSONObject headers = params.optJSONObject("headers");
        JSONObject body = params.optJSONObject("body");
        answer.to(executePost(url, headers, body == null ? new JSONObject() : body));
      } catch (Exception e) {
        onError.accept(e);
      }
    });
  }

  private static boolean isLoopback(String host) {
    if (host == null) return false;
    String h = host.toLowerCase(Locale.ROOT);
    return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h);
  }

  private static JSONObject executePost(String rawUrl, JSONObject headers, JSONObject body) throws IOException, JSONException {
    URI uri = URI.create(rawUrl.trim());
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    String host = uri.getHost();
    if (host == null || uri.getUserInfo() != null) {
      throw new IOException("Invalid FFA Hub URL");
    }
    if (!"https".equals(scheme) && !("http".equals(scheme) && isLoopback(host))) {
      throw new IOException("FFA Hub requires HTTPS");
    }

    HttpURLConnection conn = (HttpURLConnection) uri.toURL().openConnection();
    try {
      conn.setRequestMethod("POST");
      conn.setInstanceFollowRedirects(false);
      conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
      conn.setReadTimeout(READ_TIMEOUT_MS);
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
      conn.setRequestProperty("Accept", "application/json");
      if (headers != null) {
        Iterator<String> keys = headers.keys();
        while (keys.hasNext()) {
          String k = keys.next();
          String v = headers.optString(k, "");
          if (!v.isEmpty()) conn.setRequestProperty(k, v);
        }
      }

      byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
      conn.setFixedLengthStreamingMode(payload.length);
      try (OutputStream out = conn.getOutputStream()) {
        out.write(payload);
      }

      int status = conn.getResponseCode();
      InputStream stream = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
      String text = readBounded(stream);
      JSONObject parsed;
      try {
        parsed = text.isEmpty() ? new JSONObject() : new JSONObject(text);
      } catch (JSONException ignored) {
        parsed = new JSONObject().put("error", text);
      }
      return new JSONObject()
        .put("status", status)
        .put("ok", status >= 200 && status < 300)
        .put("data", parsed);
    } finally {
      conn.disconnect();
    }
  }

  private static String readBounded(InputStream in) throws IOException {
    if (in == null) return "";
    try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      byte[] buf = new byte[4096];
      int n;
      while ((n = input.read(buf)) >= 0) {
        if (out.size() + n > MAX_RESPONSE_BYTES) {
          throw new IOException("FFA Hub response exceeds 256 KiB");
        }
        out.write(buf, 0, n);
      }
      return out.toString(StandardCharsets.UTF_8.name());
    }
  }
}