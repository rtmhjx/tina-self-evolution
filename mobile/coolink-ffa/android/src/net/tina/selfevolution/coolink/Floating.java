package net.tina.selfevolution.coolink;

import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.input.InputManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsAnimation;
import android.view.WindowManager;
import android.view.WindowManager.LayoutParams;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * CooDock PetOverlayService's two layers, sharing CooLink's one page and private
 * port. Only small transparent touch targets move. The drawing surface never does.
 */
final class Floating {
  private final Body body;
  private final WindowManager windows;
  private final FrameLayout surface;
  private final Hit[] hits = new Hit[6]; // body, bubble, last line, left/right tools, close
  final FloatingInput input;
  private int serial, session;
  private boolean wanted, waiting, suspended, revealing, scheduled;
  private View touching;
  private MotionEvent down;
  private JSONObject pending;
  private final Runnable commit = this::placeHits;

  private KeyboardInsetsTracker keyboard = new KeyboardInsetsTracker();
  private boolean checking;
  private int viewportHeight, lastGap = -1;
  private final Runnable check = this::checkKeyboard;

  Floating(Body body) {
    this.body = body;
    Display display = body.app.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
    Context context = body.app.createDisplayContext(display).createWindowContext(LayoutParams.TYPE_APPLICATION_OVERLAY, null);
    windows = context.getSystemService(WindowManager.class);
    surface = new FrameLayout(context);
    input = new FloatingInput(body, context, windows, this::syncKeyboardFloor);
    for (int i = 0; i < hits.length; i++) hits[i] = new Hit(context);
    watchInsets();

    IntentFilter screen = new IntentFilter(Intent.ACTION_SCREEN_OFF);
    screen.addAction(Intent.ACTION_SCREEN_ON);
    screen.addAction(Intent.ACTION_USER_PRESENT);
    BroadcastReceiver receiver = new BroadcastReceiver() {
      @Override public void onReceive(Context c, Intent i) {
        if (on()) suspend(Intent.ACTION_SCREEN_OFF.equals(i.getAction()) || !interactive());
      }
    };
    if (Build.VERSION.SDK_INT >= 33) body.app.registerReceiver(receiver, screen, Context.RECEIVER_NOT_EXPORTED);
    else body.app.registerReceiver(receiver, screen);
  }

  boolean allowed() { return Settings.canDrawOverlays(body.app); }
  boolean on() { return session != 0; }
  boolean active(int id) { return on() && session == id && !suspended; }
  void want(boolean yes) {
    wanted = yes;
    if (!yes) hide();
    else if (waiting) show(); // the page first read its preference after onStop
    else if (on() && !suspended) body.host.emit("floating", session);
  }
  private boolean interactive() {
    return body.app.getSystemService(PowerManager.class).isInteractive()
        && !body.app.getSystemService(KeyguardManager.class).isKeyguardLocked();
  }

  private static LayoutParams params(int size, int flags) {
    LayoutParams p = new LayoutParams(size, size, LayoutParams.TYPE_APPLICATION_OVERLAY,
        LayoutParams.FLAG_NOT_FOCUSABLE | LayoutParams.FLAG_ALT_FOCUSABLE_IM |
        LayoutParams.FLAG_NOT_TOUCH_MODAL | LayoutParams.FLAG_LAYOUT_IN_SCREEN | flags, PixelFormat.TRANSLUCENT);
    p.gravity = Gravity.TOP | Gravity.LEFT;
    p.layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
    p.setFitInsetsTypes(0);
    if (Build.VERSION.SDK_INT >= 34) p.setCanPlayMoveAnimation(false);
    return p;
  }

  @SuppressWarnings("deprecation")
  void show() {
    waiting = !wanted;
    if (on() || !wanted || body.web == null || !allowed() || !interactive()) return;
    LayoutParams p = params(LayoutParams.MATCH_PARENT, LayoutParams.FLAG_NOT_TOUCHABLE | LayoutParams.FLAG_HARDWARE_ACCELERATED);
    p.softInputMode = LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
    if (Build.VERSION.SDK_INT >= 31) {
      p.alpha = Math.min(.79f, body.app.getSystemService(InputManager.class).getMaximumObscuringOpacityForTouch());
    }
    p.setTitle("Coo");
    // Never expose the activity's last frame, even if the JS thread is busy.
    surface.setAlpha(0);
    surface.setVisibility(View.VISIBLE);
    try {
      windows.addView(surface, p);
      body.takePage();
      surface.addView(body.web, new FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    } catch (RuntimeException denied) {
      surface.removeAllViews();
      remove(surface);
      Toast.makeText(body.app, "无法显示 Coo，请检查悬浮窗权限", Toast.LENGTH_SHORT).show();
      return;
    }
    session = ++serial;
    body.web.evaluateJavascript(body.atRest, null);
    body.host.emit("floating", session);
    surface.requestApplyInsets();
  }

  void hide() { waiting = false; hide(true); }
  void rendererLost() { hide(false); }
  private void hide(boolean live) {
    if (!on()) return;
    session = 0;
    reset(live);
    if (live && suspended) body.web.onResume();
    suspended = false;
    surface.removeView(body.web);
    remove(surface);
    if (live) body.host.emit("floating", 0);
  }

  private void suspend(boolean pause) {
    if (pause == suspended) return;
    suspended = pause;
    if (pause) {
      reset(true);
      surface.setAlpha(0);
      surface.setVisibility(View.INVISIBLE);
      body.web.onPause();
    } else {
      if (!allowed()) { hide(); return; }
      session = ++serial;
      body.web.onResume();
      surface.setVisibility(View.VISIBLE);
      body.web.invalidate();
      surface.requestApplyInsets();
      body.host.emit("floating", session);
    }
  }

  private void reset(boolean live) {
    surface.removeCallbacks(check);
    surface.removeCallbacks(commit);
    checking = scheduled = revealing = false;
    pending = null;
    viewportHeight = 0;
    lastGap = -1;
    keyboard = new KeyboardInsetsTracker();
    input.clear();
    if (down != null) {
      down.setAction(MotionEvent.ACTION_CANCEL);
      if (live) body.web.dispatchTouchEvent(down);
      down.recycle();
      down = null;
    }
    touching = null;
    for (Hit h : hits) h.detach();
  }

  private void remove(View view) {
    if (view.getParent() != null) try { windows.removeViewImmediate(view); } catch (RuntimeException detached) { }
  }

  /** Accept only the newest report in a display frame. During a drag even the
   * hit windows stay still until UP/CANCEL, as in PetOverlayService. */
  void frame(JSONObject layout) {
    if (!active(layout.optInt("session")) || layout.optInt("viewportW") <= 0 || layout.optInt("viewportH") <= 0) return;
    pending = layout;
    if (surface.getAlpha() == 0) {
      if (revealing) return;
      revealing = true;
      body.web.postVisualStateCallback(session, new WebView.VisualStateCallback() {
        @Override public void onComplete(long id) {
          if (!active((int)id)) return;
          revealing = false;
          surface.setAlpha(1);
          scheduleHits();
        }
      });
    } else scheduleHits();
  }

  private void scheduleHits() {
    if (scheduled || touching != null || pending == null || revealing) return;
    scheduled = true;
    surface.postOnAnimation(commit);
  }

  private void placeHits() {
    scheduled = false;
    if (pending == null || touching != null || !active(pending.optInt("session"))) return;
    int width = body.web.getWidth(), height = body.web.getHeight();
    if (width <= 0 || height <= 0) return;
    JSONObject layout = pending;
    pending = null;
    viewportHeight = layout.optInt("viewportH");
    syncKeyboardFloor();
    double sx = (double)width / layout.optInt("viewportW"), sy = (double)height / viewportHeight;
    int[] location = new int[2];
    body.web.getLocationOnScreen(location);
    JSONArray ui = layout.optJSONArray("ui");
    try {
      for (int i = 0; i < hits.length; i++) {
        JSONObject rect = i == 0 ? layout.optJSONObject("pet") : ui == null ? null : ui.optJSONObject(i - 1);
        hits[i].place(rect, sx, sy, location, width, height);
      }
    } catch (RuntimeException denied) {
      // Permission or display disappeared between the check and add/update.
      hide();
    }
  }

  private final class Hit {
    final View view;
    final LayoutParams p = params(1, 0);
    boolean attached;
    @android.annotation.SuppressLint("ClickableViewAccessibility")
    Hit(Context context) {
      view = new View(context);
      view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
      view.setOnTouchListener(Floating.this::forward);
      p.setTitle("Coo touch");
    }

    void place(JSONObject rect, double sx, double sy, int[] location, int width, int height) {
      if (rect == null) { detach(); return; }
      double x = rect.optDouble("x"), y = rect.optDouble("y"), w = rect.optDouble("w"), h = rect.optDouble("h");
      if (!Double.isFinite(x + y + w + h) || w <= 0 || h <= 0) { detach(); return; }
      int l = Math.max(0, (int)Math.floor(x * sx)), t = Math.max(0, (int)Math.floor(y * sy));
      int r = Math.min(width, (int)Math.ceil((x + w) * sx)), b = Math.min(height, (int)Math.ceil((y + h) * sy));
      if (l >= r || t >= b || (r - l == width && b - t == height)) { detach(); return; }
      int left = location[0] + l, top = location[1] + t;
      if (attached && p.x == left && p.y == top && p.width == r - l && p.height == b - t) return;
      p.x = left; p.y = top; p.width = r - l; p.height = b - t;
      if (attached) windows.updateViewLayout(view, p);
      else { windows.addView(view, p); attached = true; }
    }
    void detach() {
      if (attached) { attached = false; remove(view); }
    }
  }

  private boolean forward(View view, MotionEvent event) {
    if (!on() || suspended) return false;
    int action = event.getActionMasked();
    if (action == MotionEvent.ACTION_DOWN && touching == null) touching = view;
    if (touching != view) return false;
    int[] location = new int[2];
    body.web.getLocationOnScreen(location);
    MotionEvent copy = MotionEvent.obtain(event);
    copy.setLocation(event.getRawX() - location[0], event.getRawY() - location[1]);
    if (action == MotionEvent.ACTION_DOWN) down = MotionEvent.obtain(copy);
    try { body.web.dispatchTouchEvent(copy); } finally { copy.recycle(); }
    if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
      touching = null;
      if (down != null) { down.recycle(); down = null; }
      scheduleHits();
      body.host.emit("wakeLayout", session);
    }
    return true;
  }

  /** The settled snapshot may arrive before the first animation frame. */
  private void watchInsets() {
    surface.setOnApplyWindowInsetsListener((view, in) -> {
      if (on() && !suspended) {
        int type = WindowInsets.Type.ime();
        if (keyboard.apply(in.isVisible(type), in.getInsets(type).bottom)) syncKeyboardFloor();
        if (keyboard.needsRecheck()) scheduleCheck();
      }
      return in;
    });
    surface.setWindowInsetsAnimationCallback(new WindowInsetsAnimation.Callback(
        WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
      private boolean ime(WindowInsetsAnimation a) {
        return on() && !suspended && (a.getTypeMask() & WindowInsets.Type.ime()) != 0;
      }
      @Override public void onPrepare(WindowInsetsAnimation animation) {
        if (!ime(animation)) return;
        keyboard.begin(SystemClock.uptimeMillis());
        scheduleCheck();
      }
      @Override public WindowInsets onProgress(WindowInsets in, List<WindowInsetsAnimation> running) {
        if (keyboard.isAnimating() && keyboard.progress(in.getInsets(WindowInsets.Type.ime()).bottom, SystemClock.uptimeMillis())) {
          syncKeyboardFloor();
        }
        return in;
      }
      @Override public void onEnd(WindowInsetsAnimation animation) {
        if (!ime(animation)) return;
        keyboard.end();
        surface.requestApplyInsets();
        scheduleCheck();
      }
    });
    surface.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
      if (!on() || suspended) return;
      syncKeyboardFloor();
      scheduleHits();
      if (r - l != or - ol || b - t != ob - ot) body.host.emit("wakeLayout", session);
    });
  }

  private void scheduleCheck() {
    if (checking) return;
    checking = true;
    surface.postDelayed(check, 350);
  }
  private void checkKeyboard() {
    checking = false;
    if (!on() || suspended) return;
    WindowInsets in = surface.getRootWindowInsets();
    int type = WindowInsets.Type.ime();
    if (in != null && keyboard.recheck(in.isVisible(type), in.getInsets(type).bottom, SystemClock.uptimeMillis())) syncKeyboardFloor();
    if (keyboard.needsRecheck()) scheduleCheck();
  }

  private void syncKeyboardFloor() {
    if (!on() || suspended || viewportHeight <= 0) return;
    int height = body.web.getHeight();
    if (height <= 0) return;
    int gap = 0;
    if (keyboard.visible() || input.height() > 0) {
      int[] location = new int[2];
      body.web.getLocationOnScreen(location);
      int bottom = windows.getMaximumWindowMetrics().getBounds().bottom;
      WindowInsets in = surface.getRootWindowInsets();
      int bar = in == null ? 0 : in.getInsets(WindowInsets.Type.systemBars()).bottom;
      gap = keyboard.gap(viewportHeight, height, location[1] + height, bottom, bar, input.height());
    }
    if (gap == lastGap) return;
    lastGap = gap;
    try {
      body.host.emit("ime", new JSONObject().put("session", session).put("gap", gap).put("animating", keyboard.isAnimating()));
    } catch (JSONException impossible) { throw new IllegalStateException(impossible); }
  }
}
