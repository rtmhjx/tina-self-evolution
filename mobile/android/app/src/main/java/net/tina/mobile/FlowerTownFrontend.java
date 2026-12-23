package net.tina.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

/** Hosts Bloom's official web application; the website owns its own account and session. */
final class FlowerTownFrontend implements ServiceFrontend {
    private static final String HOME = "https://projectbloom.cn/";
    private static final int FILE_REQUEST = 17364;
    private Activity activity;
    private WebView browser;
    private View errorPage;
    private ProgressBar progress;
    private ValueCallback<Uri[]> fileCallback;

    @Override public String id() { return "flower-town"; }

    @Override public View mount(Activity activity, ServiceFrontendHost host) {
        this.activity = activity;
        LinearLayout root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xfff5f4ed);

        LinearLayout bar = new LinearLayout(activity);
        bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
        Button back = new Button(activity);
        back.setText("返回");
        back.setOnClickListener(v -> { if (!back()) activity.finish(); });
        bar.addView(back);
        TextView title = new TextView(activity);
        title.setText("花语乡");
        title.setTextColor(0xff263e2c);
        title.setTextSize(19);
        title.setPadding(12, 0, 0, 0);
        bar.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        Button refresh = new Button(activity);
        refresh.setText("刷新");
        refresh.setOnClickListener(v -> browser.reload());
        bar.addView(refresh);
        root.addView(bar);

        progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        root.addView(progress, new LinearLayout.LayoutParams(-1, 4));

        android.widget.FrameLayout container = new android.widget.FrameLayout(activity);
        root.addView(container, new LinearLayout.LayoutParams(-1, 0, 1));
        browser = new WebView(activity);
        WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(browser, false);
        container.addView(browser, new android.widget.FrameLayout.LayoutParams(-1, -1));

        LinearLayout unavailable = new LinearLayout(activity);
        unavailable.setOrientation(LinearLayout.VERTICAL);
        unavailable.setGravity(android.view.Gravity.CENTER);
        unavailable.setPadding(32, 32, 32, 32);
        unavailable.setBackgroundColor(0xfff5f4ed);
        TextView message = new TextView(activity);
        message.setText("暂时无法连接花语乡\n请检查网络后重试。");
        message.setTextColor(0xff263e2c);
        message.setTextSize(17);
        message.setGravity(android.view.Gravity.CENTER);
        unavailable.addView(message);
        Button retry = new Button(activity);
        retry.setText("重新连接");
        retry.setOnClickListener(v -> browser.reload());
        unavailable.addView(retry);
        errorPage = unavailable;
        errorPage.setVisibility(View.GONE);
        container.addView(errorPage, new android.widget.FrameLayout.LayoutParams(-1, -1));

        browser.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                return route(request.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return route(Uri.parse(url));
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                errorPage.setVisibility(View.GONE);
                progress.setVisibility(View.VISIBLE);
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showError();
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 500) showError();
            }
        });
        browser.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int value) {
                progress.setProgress(value);
                if (value == 100) progress.setVisibility(View.GONE);
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try { activity.startActivityForResult(params.createIntent(), FILE_REQUEST); return true; }
                catch (ActivityNotFoundException unavailable) { fileCallback = null; callback.onReceiveValue(null); return true; }
            }
        });
        browser.setDownloadListener((url, userAgent, disposition, type, size) -> external(Uri.parse(url)));
        browser.loadUrl(HOME);
        return root;
    }

    private void showError() {
        errorPage.setVisibility(View.VISIBLE);
        progress.setVisibility(View.GONE);
    }

    private boolean route(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if ("https".equalsIgnoreCase(scheme) && ("projectbloom.cn".equalsIgnoreCase(host)
                || "www.projectbloom.cn".equalsIgnoreCase(host))) return false;
        external(uri);
        return true;
    }

    private void external(Uri uri) {
        if (!"https".equalsIgnoreCase(uri.getScheme()) && !"http".equalsIgnoreCase(uri.getScheme())) return;
        try { activity.startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
        catch (ActivityNotFoundException ignored) { }
    }

    @Override public boolean onActivityResult(int request, int result, Intent data) {
        if (request != FILE_REQUEST) return false;
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        return true;
    }

    @Override public boolean back() {
        if (browser != null && browser.canGoBack()) { browser.goBack(); return true; }
        return false;
    }
    @Override public void resume() { if (browser != null) browser.onResume(); }
    @Override public void pause() { if (browser != null) browser.onPause(); }
    @Override public void close() {
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        if (browser != null) {
            if (browser.getParent() instanceof ViewGroup) ((ViewGroup) browser.getParent()).removeView(browser);
            browser.destroy();
            browser = null;
        }
        activity = null;
    }
}
