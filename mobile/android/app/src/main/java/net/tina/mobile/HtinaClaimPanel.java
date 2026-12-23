package net.tina.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.view.Gravity;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import java.util.function.Consumer;

/**
 * In-app interactive portal for `https://htina.top/` (CooDock Key Claiming & Showcase Center):
 * - Hardware-accelerated WebView for 60fps touch-reactive Canvas particle physics.
 * - Automatic carrier-SNI fallback from `https://htina.top/` to `https://8.137.59.209/welcome`.
 * - Exposes `window.CooDockBridge.applyClaimedKey(key)` so claimed keys can be applied to CooDock with one tap.
 */
final class HtinaClaimPanel implements AutoCloseable {
    static final String PRIMARY_URL = "https://htina.top/";
    static final String FALLBACK_URL = "https://8.137.59.209/welcome";

    private final Activity activity;
    private final Consumer<String> onKeyApplied;
    private WebView webView;
    private TextView statusView;
    private ProgressBar progressBar;
    private boolean triedFallback = false;
    private boolean closed = false;

    HtinaClaimPanel(Activity activity, Consumer<String> onKeyApplied) {
        this.activity = activity;
        this.onKeyApplied = onKeyApplied;
    }

    private int dp(float v) {
        return Math.round(v * activity.getResources().getDisplayMetrics().density);
    }

    private GradientDrawable pill(int color, int strokeColor) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(999));
        if (strokeColor != 0) d.setStroke(dp(1), strokeColor);
        return d;
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    void attach(LinearLayout parent) {
        CooPalette palette = CooAppearance.palette(activity);
        LinearLayout root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        parent.addView(root, new LinearLayout.LayoutParams(-1, -1));

        // Top compact status & action bar
        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(14), dp(6), dp(14), dp(8));

        statusView = new TextView(activity);
        statusView.setText("✦ htina.top · CooDock 密钥中心");
        statusView.setTextColor(palette.muted);
        statusView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        statusView.setTextSize(11.5f);
        bar.addView(statusView, new LinearLayout.LayoutParams(0, -2, 1f));

        Button refreshBtn = new Button(activity);
        refreshBtn.setAllCaps(false);
        refreshBtn.setText("↻ 刷新");
        refreshBtn.setTextSize(11.5f);
        refreshBtn.setTextColor(palette.ink);
        refreshBtn.setBackground(pill(palette.panel, palette.divider));
        refreshBtn.setMinHeight(0);
        refreshBtn.setMinimumHeight(0);
        refreshBtn.setMinWidth(0);
        refreshBtn.setMinimumWidth(0);
        refreshBtn.setPadding(dp(12), dp(5), dp(12), dp(5));
        refreshBtn.setOnClickListener(v -> {
            if (webView != null) webView.reload();
        });
        bar.addView(refreshBtn);

        Button browserBtn = new Button(activity);
        browserBtn.setAllCaps(false);
        browserBtn.setText("浏览器打开 ↗");
        browserBtn.setTextSize(11.5f);
        browserBtn.setTextColor(palette.onAccent);
        browserBtn.setBackground(pill(palette.accent, 0));
        browserBtn.setMinHeight(0);
        browserBtn.setMinimumHeight(0);
        browserBtn.setMinWidth(0);
        browserBtn.setMinimumWidth(0);
        browserBtn.setPadding(dp(12), dp(5), dp(12), dp(5));
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(-2, -2);
        blp.setMargins(dp(8), 0, 0, 0);
        browserBtn.setOnClickListener(v -> {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(PRIMARY_URL)));
            } catch (Exception ignored) { }
        });
        bar.addView(browserBtn, blp);
        root.addView(bar, new LinearLayout.LayoutParams(-1, -2));

        progressBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        root.addView(progressBar, new LinearLayout.LayoutParams(-1, dp(2)));

        webView = new WebView(activity);
        webView.setBackgroundColor(Color.parseColor("#0B1622"));
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.addJavascriptInterface(new Bridge(), "CooDockBridge");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (closed || progressBar == null) return;
                progressBar.setProgress(newProgress);
                progressBar.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("https://htina.top") || url.startsWith("https://8.137.59.209")) {
                    return false;
                }
                try {
                    activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (closed || statusView == null) return;
                statusView.setText("✦ htina.top · 触控粒子已就绪");
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (closed || !request.isForMainFrame()) return;
                if (!triedFallback) {
                    triedFallback = true;
                    statusView.setText("✦ 正在通过加速节点连接 htina.top…");
                    view.loadUrl(FALLBACK_URL);
                } else {
                    statusView.setText("⚠ 页面暂不可达，请检查网络后点刷新");
                }
            }
        });

        LinearLayout.LayoutParams wlp = new LinearLayout.LayoutParams(-1, 0, 1f);
        root.addView(webView, wlp);
        webView.loadUrl(PRIMARY_URL);
    }

    final class Bridge {
        @JavascriptInterface
        public void applyClaimedKey(final String key) {
            if (key == null || key.trim().isEmpty()) return;
            final String clean = key.trim();
            activity.runOnUiThread(() -> {
                if (closed || activity.isDestroyed()) return;
                ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("CooDockKey", clean));
                }
                Toast.makeText(activity, "✓ 已复制并填入领取的测试密钥！", Toast.LENGTH_LONG).show();
                if (onKeyApplied != null) {
                    onKeyApplied.accept(clean);
                }
            });
        }
    }

    void resume() {
        if (!closed && webView != null) webView.onResume();
    }

    void pause() {
        if (webView != null) webView.onPause();
    }

    boolean back() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return false;
    }

    @Override
    public void close() {
        closed = true;
        if (webView != null) {
            try {
                if (webView.getParent() instanceof android.view.ViewGroup) {
                    ((android.view.ViewGroup) webView.getParent()).removeView(webView);
                }
                webView.onPause();
                webView.stopLoading();
                webView.destroy();
            } catch (Exception ignored) { }
            webView = null;
        }
    }
}
