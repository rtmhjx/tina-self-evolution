package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.util.Base64;
import java.io.ByteArrayInputStream;
import java.io.OutputStream;
import java.net.URI;
import org.json.JSONObject;

/** Displays the upstream World's own mailbox without giving the page the mobile credential. */
class WorldPagePanel implements AutoCloseable {
    static final int PICK_WORLD_FILE = 47311, SAVE_WORLD_FILE = 47312;
    private final Activity activity;
    private final Settings settings;
    private WorldPageServer server;
    private final String title, prefix, actionHeader;
    private WebView browser;
    private URI origin;
    private boolean closed;
    private ValueCallback<Uri[]> fileSelection;
    private byte[] pendingExport;

    WorldPagePanel(Activity activity, Settings settings, String title, String prefix, String actionHeader) { this.activity = activity; this.settings = settings.managementSettings(); this.title=title;this.prefix=prefix;this.actionHeader=actionHeader; }

    void attach(LinearLayout parent) {
        CooPalette colors = CooAppearance.palette(activity);
        LinearLayout page = new LinearLayout(activity); page.setOrientation(LinearLayout.VERTICAL);
        parent.addView(page, new LinearLayout.LayoutParams(-1, -1));
        LinearLayout bar = new LinearLayout(activity); bar.setGravity(Gravity.CENTER_VERTICAL);
        TextView label = new TextView(activity); label.setText(title + " · 与当前 Coo 相连"); label.setTextSize(13); label.setTextColor(colors.muted);
        bar.addView(label, new LinearLayout.LayoutParams(0, dp(44), 1));
        Button reload = new Button(activity); reload.setText("刷新"); reload.setAllCaps(false); reload.setTextColor(colors.accent);
        reload.setOnClickListener(v -> { if (browser != null) browser.reload(); });
        bar.addView(reload, new LinearLayout.LayoutParams(dp(70), dp(44))); page.addView(bar);
        try {
            if (settings.endpoint().isEmpty()) throw new IllegalStateException("请先连接你的 Coo");
            server = new WorldPageServer(settings, prefix, actionHeader); origin = new URI(server.url());
            browser = new WebView(activity); browser.setBackgroundColor(0xfff8f3e5);
            WebSettings config = browser.getSettings(); config.setJavaScriptEnabled(true); config.setDomStorageEnabled(true); config.setUseWideViewPort(true);
            config.setAllowFileAccess(false); config.setAllowContentAccess(true); config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            config.setJavaScriptCanOpenWindowsAutomatically(false);
            browser.addJavascriptInterface(new MailboxFiles(), "CooBottleFiles");
            browser.setWebChromeClient(new WebChromeClient() {
                @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                    if (closed || !sameOrigin(Uri.parse(url))) { result.cancel(); return true; }
                    new AlertDialog.Builder(activity).setMessage(message)
                            .setPositiveButton("确认", (dialog, which) -> result.confirm())
                            .setNegativeButton("取消", (dialog, which) -> result.cancel())
                            .setOnCancelListener(dialog -> result.cancel()).show();
                    return true;
                }
                @Override public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                    if (closed || !sameOrigin(Uri.parse(url))) { result.cancel(); return true; }
                    new AlertDialog.Builder(activity).setMessage(message)
                            .setPositiveButton("确定", (dialog, which) -> result.confirm())
                            .setOnCancelListener(dialog -> result.cancel()).show();
                    return true;
                }
                @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    if (fileSelection != null) fileSelection.onReceiveValue(null);
                    fileSelection = callback;
                    try { activity.startActivityForResult(params.createIntent(), PICK_WORLD_FILE); }
                    catch (ActivityNotFoundException error) { fileSelection = null; callback.onReceiveValue(null); toast("系统文件选择器暂不可用"); }
                    return true;
                }
            });
            browser.setDownloadListener((url, agent, disposition, mime, length) -> exportUrl(url, "漂流瓶信册.json"));
            browser.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    if (sameOrigin(request.getUrl())) return false;
                    if (request.isForMainFrame() && "https".equalsIgnoreCase(request.getUrl().getScheme())) {
                        try { activity.startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); }
                        catch (ActivityNotFoundException ignored) { }
                    }
                    return true;
                }
                @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    if (sameOrigin(request.getUrl()) || "about".equals(request.getUrl().getScheme())) return null;
                    return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
                }
                @Override public void onPageStarted(WebView view, String url, Bitmap icon) { if (!closed) label.setText("正在打开" + title + "…"); }
                @Override public void onPageFinished(WebView view, String url) {
                    if (closed) return;
                    label.setText("信箱连接暂不可用".equals(view.getTitle()) ? "信箱暂未连接" : title + " · 与当前 Coo 相连");
                    // Upstream exports a Blob through <a download>. Android WebView
                    // needs a document-save handoff; the upstream UI stays intact.
                    if (sameOrigin(Uri.parse(url))) view.evaluateJavascript(
                            "(()=>{if(window.__cooBottleDownloads)return;window.__cooBottleDownloads=true;document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[download]');if(!a||!a.download||!(a.href.startsWith('blob:')||a.origin===location.origin))return;e.preventDefault();fetch(a.href).then(r=>r.blob()).then(b=>{var f=new FileReader();f.onload=()=>CooBottleFiles.save(a.download,String(f.result));f.readAsDataURL(b);}).catch(()=>CooBottleFiles.error());},true);})()", null);
                }
            });
            page.addView(browser, new LinearLayout.LayoutParams(-1, 0, 1));
            browser.loadUrl(server.url());
        } catch (Exception error) {
            label.setText("请先连接 Coo，再打开漂流瓶 World。");
            if (server != null) { server.close(); server = null; }
        }
    }

    private boolean sameOrigin(Uri uri) {
        if (origin == null || uri == null) return false;
        return "http".equalsIgnoreCase(uri.getScheme()) && "127.0.0.1".equals(uri.getHost()) && origin.getPort() == uri.getPort();
    }
    private void exportUrl(String url, String filename) {
        if (browser == null || closed || !(url.startsWith("blob:") || sameOrigin(Uri.parse(url)))) return;
        browser.evaluateJavascript("fetch(" + JSONObject.quote(url) + ").then(r=>r.blob()).then(b=>{var f=new FileReader();f.onload=()=>CooBottleFiles.save(" + JSONObject.quote(filename) + ",String(f.result));f.readAsDataURL(b);}).catch(()=>CooBottleFiles.error())", null);
    }
    public final class MailboxFiles {
        @JavascriptInterface public void save(String filename, String dataUrl) {
            if (closed || dataUrl == null) return;
            try {
                int comma = dataUrl.indexOf(',');
                if (comma < 0 || !dataUrl.substring(0, comma).endsWith(";base64") || dataUrl.length() > 48 * 1024 * 1024) throw new IllegalArgumentException();
                byte[] bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);
                if (bytes.length > 32 * 1024 * 1024) throw new IllegalArgumentException();
                String name = filename == null || filename.isBlank() ? "漂流瓶信册.json" : filename.replaceAll("[\\\\/\\r\\n]", "_");
                activity.runOnUiThread(() -> {
                    if (closed) return;
                    if (pendingExport != null) { toast("请先完成当前文件保存"); return; }
                    pendingExport = bytes;
                    try {
                        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE, name);
                        activity.startActivityForResult(intent, SAVE_WORLD_FILE);
                    } catch (ActivityNotFoundException error) { pendingExport = null; toast("系统文件保存器暂不可用"); }
                });
            } catch (Exception error) { activity.runOnUiThread(() -> toast("文件未能准备好，请重新导出")); }
        }
        @JavascriptInterface public void error() { activity.runOnUiThread(() -> toast("未能导出文件，请稍后重试")); }
    }
    boolean onActivityResult(int request, int result, Intent data) {
        if (request == PICK_WORLD_FILE) {
            ValueCallback<Uri[]> callback = fileSelection; fileSelection = null;
            if (callback != null) callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            return true;
        }
        if (request == SAVE_WORLD_FILE) {
            byte[] bytes = pendingExport; pendingExport = null;
            if (result == Activity.RESULT_OK && data != null && data.getData() != null && bytes != null) {
                Uri destination = data.getData();
                new Thread(() -> {
                    try (OutputStream output = activity.getContentResolver().openOutputStream(destination, "wt")) {
                        if (output == null) throw new IllegalStateException();
                        output.write(bytes); output.flush(); activity.runOnUiThread(() -> toast("信册已保存"));
                    } catch (Exception error) { activity.runOnUiThread(() -> toast("文件未能保存，请重新导出")); }
                }, "coo-mailbox-export").start();
            }
            return true;
        }
        return false;
    }
    private void toast(String text) { if (!closed) Toast.makeText(activity, text, Toast.LENGTH_SHORT).show(); }
    boolean back() { if (browser != null && browser.canGoBack()) { browser.goBack(); return true; } return false; }
    void pause() { if (browser != null) browser.onPause(); }
    void resume() { if (browser != null) browser.onResume(); }
    @Override public void close() {
        closed = true;
        if (fileSelection != null) { fileSelection.onReceiveValue(null); fileSelection = null; }
        pendingExport = null;
        if (browser != null) {
            if (browser.getParent() instanceof ViewGroup) ((ViewGroup) browser.getParent()).removeView(browser);
            browser.stopLoading(); browser.removeJavascriptInterface("CooBottleFiles"); browser.destroy(); browser = null;
        }
        if (server != null) { server.close(); server = null; }
    }
    private int dp(float n) { return Math.round(n * activity.getResources().getDisplayMetrics().density); }
}
