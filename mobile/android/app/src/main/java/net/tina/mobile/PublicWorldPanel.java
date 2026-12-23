package net.tina.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.Bitmap;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import java.net.URI;

/** Hosts an independent World website; its account and session belong to that website. */
final class PublicWorldPanel implements AutoCloseable {
    static final int PICK_WEB_FILE = 141;
    private final int INK, MUTED, ACCENT, PANEL, BACKGROUND;
    private static final String STARPOST = "https://starpost.com.cn/";
    private static final String STARPOST_OWNER = "https://starpost.com.cn/app/owner";

    private final Activity activity;
    private LinearLayout container;
    private WebView browser;
    private ValueCallback<Uri[]> fileChoice;
    private URI origin;
    private boolean closed;
    private boolean pageFailed;
    private boolean fallbackAttempted;
    private boolean clearFailedHistory;
    private boolean importantChat;

    PublicWorldPanel(Activity activity) {
        this.activity = activity;
        CooPalette colors = CooAppearance.palette(activity);
        INK = colors.ink; MUTED = colors.muted; ACCENT = colors.accent; PANEL = colors.panel; BACKGROUND = colors.background;
    }

    void attach(LinearLayout parent) {
        importantChat = false;
        container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        parent.addView(container, new LinearLayout.LayoutParams(-1, -1));
        directory();
    }

    /** Starpost's own private conversation, using the same WebView account as the directory. */
    void attachImportantChat(LinearLayout parent) {
        importantChat = true;
        if (container != null) {
            if (container.getParent() instanceof ViewGroup) ((ViewGroup) container.getParent()).removeView(container);
            parent.addView(container, new LinearLayout.LayoutParams(-1, -1));
            resume();
            return;
        }
        container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        parent.addView(container, new LinearLayout.LayoutParams(-1, -1));
        open(STARPOST_OWNER);
    }

    void detachImportantChat() {
        pause();
        if (container != null && container.getParent() instanceof ViewGroup)
            ((ViewGroup) container.getParent()).removeView(container);
    }

    private void directory() {
        releaseBrowser();
        if (closed || container == null) return;
        container.removeAllViews();
        TextView title = text("公网 World", 22, INK);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        container.addView(title);
        TextView intro = text("打开 World 自己提供的网页；各站点使用各自的账号和连接。", 14, MUTED);
        intro.setPadding(0, dp(7), 0, dp(16));
        container.addView(intro);

        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setBackground(round(PANEL));
        TextView name = text("✦  星邮", 19, INK);
        name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        card.addView(name);
        TextView detail = text("公网会话、动态与游戏 · 官方网页", 14, MUTED);
        detail.setPadding(0, dp(6), 0, dp(10));
        card.addView(detail);
        card.addView(button("打开星邮  ›", () -> open(STARPOST)));
        container.addView(card, new LinearLayout.LayoutParams(-1, -2));

        TextView other = text("其他公网 World", 17, INK);
        other.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        other.setPadding(0, dp(24), 0, dp(8));
        container.addView(other);
        TextView note = text("填写已有 World 的 HTTPS 网页地址。", 13, MUTED);
        container.addView(note);
        EditText address = new EditText(activity);
        address.setSingleLine(true);
        address.setTextSize(15);
        address.setTextColor(INK);
        address.setHintTextColor(MUTED);
        address.setHint("https://…");
        address.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        address.setPadding(dp(14), dp(4), dp(14), dp(4));
        address.setBackground(round(PANEL));
        LinearLayout.LayoutParams field = new LinearLayout.LayoutParams(-1, dp(50));
        field.setMargins(0, dp(10), 0, dp(8));
        container.addView(address, field);
        container.addView(button("打开网页  ›", () -> open(address.getText().toString())));
    }

    private void open(String address) {
        try { origin = PublicWorldAddress.parse(address); }
        catch (IllegalArgumentException invalid) { toast(invalid.getMessage()); return; }
        fallbackAttempted = false;
        clearFailedHistory = false;
        releaseBrowser();
        container.removeAllViews();

        LinearLayout bar = new LinearLayout(activity);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.addView(button("‹ 入口", this::directory));
        TextView host = text(origin.getHost(), 14, MUTED);
        host.setSingleLine(true);
        host.setPadding(dp(10), 0, dp(8), 0);
        bar.addView(host, new LinearLayout.LayoutParams(0, -2, 1));
        bar.addView(button("刷新", () -> { if (browser != null) browser.reload(); }));
        if (!importantChat) container.addView(bar);

        ProgressBar progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        container.addView(progress, new LinearLayout.LayoutParams(-1, dp(3)));
        TextView state = text("正在打开…", 12, MUTED);
        state.setPadding(0, dp(4), 0, dp(4));
        if (importantChat) { state.setVisibility(View.GONE); state.setOnClickListener(v -> retryIfFailed()); }
        container.addView(state);
        browser = new WebView(activity);
        browser.setBackgroundColor(BACKGROUND);
        WebSettings config = browser.getSettings();
        config.setJavaScriptEnabled(true);
        config.setDomStorageEnabled(true);
        config.setAllowFileAccess(false);
        config.setAllowContentAccess(true);
        config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        config.setJavaScriptCanOpenWindowsAutomatically(false);
        browser.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
                if (!closed && browser == view) { pageFailed = false; state.setText("正在打开…"); if (importantChat) state.setVisibility(View.GONE); }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                URI target;
                try { target = new URI(request.getUrl().toString()); } catch (Exception invalid) { return true; }
                if (PublicWorldAddress.sameOrigin(origin, target)) return false;
                if ("https".equalsIgnoreCase(target.getScheme())) {
                    try { activity.startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); }
                    catch (ActivityNotFoundException ignored) { toast("未找到可打开链接的浏览器"); }
                }
                return true;
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!closed && browser == view && !pageFailed) {
                    try {
                        if (PublicWorldAddress.sameOrigin(origin, new URI(url))) {
                            if (clearFailedHistory) { view.clearHistory(); clearFailedHistory = false; }
                            state.setText("站点已打开");
                            if (importantChat) state.setVisibility(View.GONE);
                        }
                    }
                    catch (Exception ignored) { }
                }
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!closed && browser == view && request.isForMainFrame()) {
                    pageFailed = true;
                    URI fallback = null;
                    try {
                        if (!fallbackAttempted) fallback = PublicWorldAddress.starpostFallback(origin, new URI(request.getUrl().toString()));
                    } catch (Exception ignored) { }
                    if (fallback != null) {
                        fallbackAttempted = true;
                        clearFailedHistory = true;
                        origin = fallback;
                        host.setText(origin.getHost() + " · 官方备用");
                        state.setText("官网域名连接失败，正在使用官方备用地址…");
                        String next = origin.toString();
                        view.post(() -> { if (!closed && browser == view) view.loadUrl(next); });
                        return;
                    }
                    state.setText("暂时无法连接（" + error.getDescription() + "），请检查网络后刷新");
                    if (importantChat) { state.setText("暂时无法连接，点击这里重试"); state.setVisibility(View.VISIBLE); }
                }
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                if (!closed && browser == view) { pageFailed = true; state.setText("安全连接失败，请检查站点证书后点击这里重试"); if (importantChat) state.setVisibility(View.VISIBLE); }
            }
        });
        browser.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int value) {
                progress.setProgress(value); progress.setVisibility(value >= 100 ? View.GONE : View.VISIBLE);
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileChoice != null) fileChoice.onReceiveValue(null);
                fileChoice = callback;
                try { activity.startActivityForResult(params.createIntent(), PICK_WEB_FILE); return true; }
                catch (ActivityNotFoundException unavailable) { fileChoice = null; callback.onReceiveValue(null); toast("未找到文件选择器"); return true; }
            }
        });
        container.addView(browser, new LinearLayout.LayoutParams(-1, 0, 1));
        browser.loadUrl(origin.toString());
    }

    void onFileResult(int result, Intent data) {
        if (fileChoice == null) return;
        ValueCallback<Uri[]> callback = fileChoice; fileChoice = null;
        callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
    }

    boolean back() {
        if (browser == null) return false;
        if (browser.canGoBack()) browser.goBack(); else if (importantChat) return false; else directory();
        return true;
    }

    void resume() { if (browser != null) browser.onResume(); }
    void pause() { if (browser != null) browser.onPause(); }
    void retryIfFailed() { if (pageFailed) open(STARPOST_OWNER); }
    private void releaseBrowser() {
        if (fileChoice != null) { fileChoice.onReceiveValue(null); fileChoice = null; }
        if (browser == null) return;
        if (browser.getParent() instanceof ViewGroup) ((ViewGroup) browser.getParent()).removeView(browser);
        browser.stopLoading(); browser.destroy(); browser = null;
    }
    @Override public void close() { closed = true; releaseBrowser(); }
    private TextView text(String value, int size, int color) { TextView view = new TextView(activity); view.setText(value); view.setTextSize(size); view.setTextColor(color); return view; }
    private Button button(String label, Runnable action) { Button b = new Button(activity); b.setText(label); b.setTextColor(ACCENT); b.setAllCaps(false); b.setOnClickListener(view -> action.run()); return b; }
    private GradientDrawable round(int color) { GradientDrawable d = new GradientDrawable(); d.setColor(color); d.setCornerRadius(dp(14)); return d; }
    private int dp(float value) { return Math.round(value * activity.getResources().getDisplayMetrics().density); }
    private void toast(String message) { Toast.makeText(activity, message, Toast.LENGTH_SHORT).show(); }
}
