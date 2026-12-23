// Generated from Tina by tools/sync-coo-workbench.mjs.
package net.tina.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** Optional World web surface. No World or desktop-pet resource is bundled or started here. */
public final class WorldPanelActivity extends Activity {
    private static final ThreadPoolExecutor AUTH = new ThreadPoolExecutor(1, 2, 30, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(8), runnable -> {
                Thread thread = new Thread(runnable, "Tina-Panel-Session"); thread.setDaemon(true); return thread;
            });
    private WebView web;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        String url = getIntent().getStringExtra("url");
        if (!allowedUrl(url)) { finish(); return; }
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setBackgroundColor(Color.rgb(14, 18, 26));
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(this, 16), dp(this, 8), dp(this, 8), dp(this, 8));
        TextView title = new TextView(this);
        title.setText(getIntent().getStringExtra("title"));
        title.setTextColor(Color.rgb(230, 238, 248)); title.setTextSize(17);
        title.setSingleLine(); title.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(title, new LinearLayout.LayoutParams(0, dp(this, 40), 1));
        Button close = new Button(this); close.setText("关闭");
        close.setOnClickListener(view -> finish());
        bar.addView(close, new LinearLayout.LayoutParams(dp(this, 76), dp(this, 44)));
        page.addView(bar);
        web = new WebView(this);
        configureWebView(web, url, getIntent().getStringExtra("bridge_token"));
        page.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(page);
        loadPanel(web, url, getIntent().getStringExtra("bridge_token"));
    }

    public static boolean allowedUrl(String raw) {
        if (raw == null || raw.length() > 4096) return false;
        try {
            URI uri = new URI(raw);
            return ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                    && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (Exception invalid) { return false; }
    }

    static boolean runtimeUrl(String raw) {
        if (!allowedUrl(raw)) return false;
        try {
            URI uri = new URI(raw);
            String host = uri.getHost();
            return "http".equalsIgnoreCase(uri.getScheme()) && uri.getPort() == 8879 && ("127.0.0.1".equals(host)
                    || "localhost".equalsIgnoreCase(host) || "[::1]".equals(host) || "::1".equals(host));
        } catch (Exception invalid) { return false; }
    }

    /** Cookie is HttpOnly and scoped by the host to panel HTTP/WS, never full control APIs. */
    static void loadPanel(WebView web, String url, String bridgeToken) {
        if (!allowedUrl(url)) return;
        if (!runtimeUrl(url)) { web.loadUrl(url); return; }
        if (bridgeToken == null || bridgeToken.isEmpty()) { panelError(web); return; }
        try {
            URI original = new URI(url);
            String canonical = new URI("http", null, "127.0.0.1", 8879,
                    original.getPath(), original.getQuery(), original.getFragment()).toASCIIString();
            AUTH.execute(() -> {
                HttpURLConnection connection = null;
                try {
                    connection = (HttpURLConnection) new URL("http://127.0.0.1:8879/api/panel-session").openConnection();
                    connection.setRequestMethod("POST"); connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(5000); connection.setReadTimeout(5000);
                    connection.setRequestProperty("Authorization", "Bearer " + bridgeToken);
                    connection.setRequestProperty("Content-Type", "application/json");
                    connection.setDoOutput(true); connection.setFixedLengthStreamingMode(2);
                    try (java.io.OutputStream output = connection.getOutputStream()) { output.write(new byte[]{'{', '}'}); }
                    if (connection.getResponseCode() != 200) throw new IllegalStateException("panel_session_unavailable");
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    try (InputStream input = connection.getInputStream()) {
                        byte[] buffer = new byte[1024]; int count;
                        while ((count = input.read(buffer)) >= 0) {
                            if (bytes.size() + count > 8192) throw new IllegalStateException("panel_session_response_too_large");
                            bytes.write(buffer, 0, count);
                        }
                    }
                    JSONObject result = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
                    String cookie = result.optString("cookie");
                    String lower = cookie.toLowerCase(java.util.Locale.ROOT).replace(" ", "");
                    if (!cookie.startsWith("tina_panel_session=") || cookie.indexOf('\r') >= 0 || cookie.indexOf('\n') >= 0
                            || !lower.contains(";httponly") || !lower.contains(";samesite=strict")
                            || !lower.contains(";path=/") || lower.contains(";domain="))
                        throw new IllegalStateException("invalid_panel_cookie");
                    web.post(() -> {
                        CookieManager cookies = CookieManager.getInstance();
                        cookies.setAcceptCookie(true); cookies.setAcceptThirdPartyCookies(web, false);
                        cookies.setCookie("http://127.0.0.1:8879/", cookie, accepted -> {
                            if (Boolean.TRUE.equals(accepted) && web.isAttachedToWindow()) web.loadUrl(canonical);
                            else panelError(web);
                        });
                    });
                } catch (Exception unavailable) { web.post(() -> panelError(web)); }
                finally { if (connection != null) connection.disconnect(); }
            });
        } catch (Exception unavailable) { panelError(web); }
    }

    private static void panelError(WebView web) {
        if (web.isAttachedToWindow()) web.loadData("<body style='background:#121924;color:#e0e8f4;font:16px sans-serif;padding:24px'>本机 World 面板暂未连接。请确认内核正在运行，然后重新打开。</body>", "text/html; charset=utf-8", "UTF-8");
    }

    @SuppressLint("SetJavaScriptEnabled")
    static void configureWebView(WebView web, String initialUrl, String bridgeToken) {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false); settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false); settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        web.setBackgroundColor(Color.TRANSPARENT);
        // No addJavascriptInterface: web content has no direct Android command object.
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
            @Override public void onGeolocationPermissionsShowPrompt(String origin, android.webkit.GeolocationPermissions.Callback callback) {
                callback.invoke(origin, false, false);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                return !allowedUrl(url);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !allowedUrl(url);
            }
        });
    }

    static int dp(Context context, int value) { return Math.round(context.getResources().getDisplayMetrics().density * value); }

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override protected void onDestroy() {
        if (web != null) {
            if (web.getParent() instanceof ViewGroup) ((ViewGroup) web.getParent()).removeView(web);
            web.onPause(); web.stopLoading(); web.destroy(); web = null;
        }
        super.onDestroy();
    }
}
