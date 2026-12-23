package net.tina.selfevolution.coolink;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/** The screen: the page from edge to edge, the system's bars and keyboard told to it, and the system's questions asked for it. */
public final class MainActivity extends Activity {
  interface Allowed { void is(boolean ok); }
  private static final int LIGHT_BARS = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;

  private Body body;
  private FrameLayout all;
  private String insets = "";
  private ValueCallback<Uri[]> picking;
  private Allowed asking;

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    CrashLog.install(this);
    String prevCrash = CrashLog.read(this);
    if (prevCrash != null) {
      showCrashScreen(prevCrash);
      return;
    }
    try {
      initUi();
    } catch (Throwable e) {
      showCrashScreen(CrashLog.save(this, "MainActivity.onCreate", e));
    }
  }

  private void initUi() {
    getWindow().setDecorFitsSystemWindows(false);
    getWindow().setStatusBarColor(Color.TRANSPARENT);
    getWindow().setNavigationBarColor(Color.TRANSPARENT);
    getWindow().setNavigationBarContrastEnforced(false);
    all = new FrameLayout(this);
    setContentView(all);
    body = Body.get(this);
    all.setOnApplyWindowInsetsListener((v, in) -> {
      Insets bars = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()), keys = in.getInsets(WindowInsets.Type.ime());
      float d = getResources().getDisplayMetrics().density;
      // the page gets shorter by the keyboard, which then covers the gesture bar
      all.setPadding(0, 0, 0, keys.bottom);
      body.atRest = tell(bars.top / d, bars.bottom / d);
      insets = tell(bars.top / d, keys.bottom > 0 ? 0 : bars.bottom / d);
      tellInsets();
      return WindowInsets.CONSUMED;
    });
  }

  private void showCrashScreen(String report) {
    body = null;
    float d = getResources().getDisplayMetrics().density;
    int pad = Math.round(16 * d);
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setBackgroundColor(Color.WHITE);
    root.setPadding(pad, Math.round(44 * d), pad, pad);

    TextView title = new TextView(this);
    title.setText("CooLink 发生异常，请先检查日志中的个人信息再分享");
    title.setTextColor(Color.parseColor("#1B1724"));
    title.setTextSize(16f);
    title.setTypeface(Typeface.DEFAULT_BOLD);
    root.addView(title);

    LinearLayout btns = new LinearLayout(this);
    btns.setOrientation(LinearLayout.HORIZONTAL);
    btns.setPadding(0, Math.round(12 * d), 0, Math.round(12 * d));

    Button copyBtn = new Button(this);
    copyBtn.setText("复制日志");
    copyBtn.setOnClickListener((v) -> {
      ClipboardManager cm = getSystemService(ClipboardManager.class);
      if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("coolink-crash", report));
      Toast.makeText(this, "已复制崩溃日志", Toast.LENGTH_SHORT).show();
    });
    btns.addView(copyBtn);

    Button retryBtn = new Button(this);
    retryBtn.setText("清除并重试");
    retryBtn.setOnClickListener((v) -> {
      CrashLog.clear(this);
      recreate();
    });
    btns.addView(retryBtn);
    root.addView(btns);

    ScrollView scroll = new ScrollView(this);
    TextView tv = new TextView(this);
    tv.setText(report);
    tv.setTextColor(Color.parseColor("#222222"));
    tv.setTextSize(12f);
    tv.setTypeface(Typeface.MONOSPACE);
    tv.setTextIsSelectable(true);
    scroll.addView(tv);
    root.addView(scroll, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
    setContentView(root);
  }

  private static String tell(float top, float bottom) { return "(s=>{if(!s)return;s.setProperty('--safe-top','" + top + "px');s.setProperty('--safe-bottom','" + bottom + "px')})(document.documentElement?.style);dispatchEvent(new Event('resize'))"; }
  void tellInsets() { if (body != null && body.web != null && body.shown() == this && insets != null && !insets.isEmpty()) body.web.evaluateJavascript(insets, null); }
  void offerReload() {
    Button retry = new Button(this);
    retry.setText("画面暂时不可用，点此重试");
    retry.setOnClickListener(v -> showPage());
    all.addView(retry, new FrameLayout.LayoutParams(-2, -2, android.view.Gravity.CENTER));
  }
  @Override protected void onStart() {
    super.onStart();
    showPage();
  }
  private void showPage() {
    if (body == null || all == null) return;
    try {
      if (body.web == null) all.removeAllViews();
      body.showIn(this, all);
      tellInsets();
      colourBars();
      body.host.notices.clear();
    } catch (Throwable e) {
      showCrashScreen(CrashLog.save(this, "MainActivity.onStart", e));
    }
  }
  // a file being chosen is still this app's business
  @Override protected void onStop() { super.onStop(); if (body != null && picking == null) body.floating.show(); }
  @Override protected void onDestroy() { super.onDestroy(); if (body != null) body.leave(this); }

  /** Back puts away the page's topmost thing; with nothing to put away it leaves, and Coo stays connected if it may. */
  @SuppressWarnings("deprecation") @Override public void onBackPressed() {
    if (body == null || body.web == null) { super.onBackPressed(); return; }
    body.web.evaluateJavascript("window.coolink?.back?.() ?? false", (did) -> { if (!"true".equals(did)) moveTaskToBack(true); });
  }

  void colourBars() {
    if (body == null) return;
    WindowInsetsController ctrl = getWindow().getInsetsController();
    if (ctrl != null) ctrl.setSystemBarsAppearance(body.dark ? 0 : LIGHT_BARS, LIGHT_BARS);
  }

  /* ---------- the system's own questions ---------- */
  void askFor(String permission, Allowed then) {
    if (checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) { then.is(true); return; }
    asking = then;
    requestPermissions(new String[]{permission}, 1);
  }
  @Override public void onRequestPermissionsResult(int code, String[] what, int[] given) { Allowed a = asking; asking = null; if (a != null) a.is(given.length > 0 && given[0] == PackageManager.PERMISSION_GRANTED); }

  /** The system asks for this one on a page of its own settings. */
  void askToFloat(Allowed then) {
    if (body == null) { then.is(false); return; }
    if (body.floating.allowed()) { then.is(true); return; }
    asking = then;
    startActivityForResult(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())), 2);
  }

  boolean pickFiles(ValueCallback<Uri[]> take, WebChromeClient.FileChooserParams p) {
    if (picking != null) picking.onReceiveValue(null);
    picking = take;
    Intent i = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, p.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE);
    // file managers know a zip by many names; what is no pack is told apart once it is read
    String[] types = p.getAcceptTypes();
    i.setType(types.length > 0 && types[0].startsWith("image") ? "image/*" : "*/*");
    try { startActivityForResult(i, 1); return true; } catch (RuntimeException e) { picking = null; return false; }
  }
  @Override protected void onActivityResult(int code, int result, Intent data) {
    if (code == 2) { Allowed a = asking; asking = null; if (a != null) a.is(body != null && body.floating.allowed()); return; }
    ValueCallback<Uri[]> take = picking;
    picking = null;
    if (take == null) return;
    Uri[] got = null;
    if (result == RESULT_OK && data != null) {
      if (data.getClipData() != null) { got = new Uri[data.getClipData().getItemCount()]; for (int i = 0; i < got.length; i++) got[i] = data.getClipData().getItemAt(i).getUri(); }
      else if (data.getData() != null) got = new Uri[]{data.getData()};
    }
    take.onReceiveValue(got);
  }
}
