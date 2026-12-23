package net.tina.selfevolution.coolink;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.SystemClock;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

/**
 * The page Coo lives in, and the one WebView that shows it. It belongs to the process and not to the screen: leaving the
 * app keeps Coo connected for as long as StayService holds the process, and coming back finds the same page.
 */
final class Body {
  static final String ORIGIN = "http://coolink.localhost", TAG = "CooLink";
  @SuppressLint("StaticFieldLeak") private static Body one;

  static Body get(Context c) { if (one == null) one = new Body(c.getApplicationContext()); return one; }
  /** The page, when there is one already. */
  static Body here() { return one; }

  final Context app;
  volatile WebView web;
  final Host host;
  final Floating floating;
  /** The system's bars as the page is told of them, with the keyboard away. */
  String atRest = "";
  /** The page is in its night colours, so the system's icons over it are light. */
  boolean dark;
  private final MutableContextWrapper around;
  private MainActivity shown;
  private long retryAfter;

  private Body(Context app) {
    this.app = app;
    around = new MutableContextWrapper(app);
    if ((app.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);
    host = new Host(this);
    floating = new Floating(this);
    createPage();
  }

  @SuppressLint("SetJavaScriptEnabled")
  private void createPage() {
    web = new WebView(around);
    Pages pages = new Pages(app, host);
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setMediaPlaybackRequiresUserGesture(false);
    s.setTextZoom(100); // the app has its own size setting
    web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
    web.setLayerType(WebView.LAYER_TYPE_HARDWARE, null);
    web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
    web.setBackgroundColor(Color.TRANSPARENT); // over another app there is only Coo
    web.setWebChromeClient(new WebChromeClient() {
      // the camera, for the page itself to read a pairing code; speech is recognized by the phone (Ears), and a figure gets neither
      @Override public void onPermissionRequest(PermissionRequest r) {
        String[] want = r.getResources();
        if (shown == null || !r.getOrigin().toString().equals(ORIGIN + "/") || want.length != 1 || !want[0].equals(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) { r.deny(); return; }
        WebView page = web;
        shown.askFor("android.permission.CAMERA", (ok) -> { if (page == web) { if (ok && shown != null) r.grant(want); else r.deny(); } });
      }
      @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> take, FileChooserParams p) { return shown != null && shown.pickFiles(take, p); }
      @Override public boolean onConsoleMessage(ConsoleMessage m) { if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.e(TAG, "page error on line " + m.lineNumber()); return true; }
    });
    web.setWebViewClient(new WebViewClient() {
      @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) { return pages.answer(r); }
      // links Coo sends open in the browser
      @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { if (r.getUrl().toString().startsWith(ORIGIN + "/")) return false; if (r.isForMainFrame()) openOutside(r.getUrl()); return true; }
      @Override public void onPageFinished(WebView v, String url) { if (shown != null) shown.tellInsets(); }
      @Override public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
        if (v == web) rendererLost(v);
        return true;
      }
    });
    web.loadUrl(ORIGIN + "/");
  }

  // Like PetOverlayService, retire the whole dead page. Cap automatic recovery
  // so a failing renderer or figure cannot start an endless reload loop.
  private void rendererLost(WebView old) {
    boolean over = floating.on();
    ViewGroup parent = (ViewGroup) old.getParent();
    host.disconnectPage();
    floating.rendererLost();
    if (old.getParent() != null) parent.removeView(old);
    web = null;
    old.destroy();
    long now = SystemClock.elapsedRealtime();
    if (now >= retryAfter) {
      retryAfter = now + 60000;
      try {
        createPage();
        if (over) floating.show();
        else if (shown != null && parent != null) showIn(shown, parent);
        return;
      } catch (RuntimeException unavailable) {
        if (web != null) {
          if (web.getParent() != null) ((ViewGroup)web.getParent()).removeView(web);
          web.destroy();
          web = null;
        }
      }
    }
    if (shown != null) shown.offerReload();
    else Toast.makeText(app, "小人画面暂时不可用，请重新打开 CooLink", Toast.LENGTH_SHORT).show();
  }

  MainActivity shown() { return shown; }
  void showIn(MainActivity a, ViewGroup place) {
    floating.hide();
    if (web == null) createPage();
    if (web.getParent() == place) return;
    takePage();
    shown = a;
    around.setBaseContext(a);
    place.addView(web, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
  }
  /** Out of the activity it is in, if any. */
  void takePage() {
    if (shown == null) return;
    host.stopListening();
    if (web != null && web.getParent() instanceof ViewGroup) ((ViewGroup) web.getParent()).removeView(web);
    around.setBaseContext(app);
    shown = null;
  }
  void leave(MainActivity a) { if (a == shown) takePage(); }
  void openApp() { app.startActivity(new Intent(app, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
  void openOutside(Uri url) {
    if (!"http".equals(url.getScheme()) && !"https".equals(url.getScheme())) return;
    try { app.startActivity(new Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); } catch (RuntimeException e) { Log.w(TAG, "no browser", e); }
  }
}
