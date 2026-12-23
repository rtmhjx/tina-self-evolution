package net.tina.selfevolution.coolink;

import android.content.Context;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowManager.LayoutParams;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONException;
import org.json.JSONObject;

/** CooDock PetChatWindow, using CooLink's private message port. Only this
 * explicitly opened editor can take IME focus. Drafts never go to disk. */
final class FloatingInput {
  private final Body body;
  private final Context context;
  private final WindowManager windows;
  private final Runnable resize;
  private final Handler main = new Handler(Looper.getMainLooper());
  private Panel panel;
  private EditText editor;
  private Button send;
  private VoiceActivity voice;
  private int session, ticket, sequence, pending, height;
  private String draft = "", spoken = "";
  private final Runnable timeout = () -> ack(pending, false);

  FloatingInput(Body body, Context context, WindowManager windows, Runnable resize) {
    this.body = body;
    this.context = context;
    this.windows = windows;
    this.resize = resize;
  }

  int height() { return height; }
  private void height(int h) {
    if (h != height) { height = h; resize.run(); }
  }

  void show(int session, String kind) {
    if (!body.floating.allowed() || pending != 0) return;
    this.session = session;
    if ("text".equals(kind)) {
      closeVoice();
      edit();
    } else if ("voice".equals(kind) && voice == null && ticket == 0) {
      dismiss(true);
      int request = ticket = ++sequence;
      try {
        context.startActivity(new Intent(context, VoiceActivity.class).putExtra("ticket", request)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS | Intent.FLAG_ACTIVITY_NO_ANIMATION));
        main.postDelayed(() -> {
          if (ticket == request && voice == null) { ticket = 0; notice("系统未打开听写窗口，可点文字输入"); }
        }, 8000);
      } catch (RuntimeException unavailable) {
        ticket = 0;
        notice("无法打开听写，可使用文字输入");
        edit();
      }
    }
  }

  boolean attach(VoiceActivity activity, int request) {
    if (request == 0 || ticket != request || !body.floating.active(session) || voice != null) return false;
    voice = activity;
    return true;
  }
  void voiceHeight(VoiceActivity activity, int h) { if (voice == activity) height(h); }
  void endVoice(VoiceActivity activity, String words) {
    if (activity != voice) return;
    voice = null;
    ticket = 0;
    height(0);
    if (words == null || !body.floating.active(session) || !body.floating.allowed()) return;
    if (!words.isEmpty()) {
      spoken = draft.isEmpty() ? words : "";
      draft += words;
    }
    edit(); // recognition is only a draft, sending is an explicit action
  }
  private void closeVoice() {
    ticket = 0;
    if (voice != null) voice.close(null);
  }

  @SuppressWarnings("deprecation")
  private void edit() {
    if (editor != null) { editor.requestFocus(); showKeyboard(); return; }
    Panel content = new Panel(context, body.dark, "和 Coo 说话", () -> dismiss(true));
    LinearLayout row = new LinearLayout(context);
    row.setGravity(Gravity.CENTER_VERTICAL);
    EditText field = new EditText(context);
    field.setHint("说点什么…");
    field.setTextColor(content.ink);
    field.setHintTextColor(content.muted);
    field.setTextSize(16);
    field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    field.setMaxLines(4);
    field.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
    field.setFilters(new InputFilter[]{new InputFilter.LengthFilter(16000)});
    field.setSaveEnabled(false);
    field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
    field.setText(draft);
    field.setSelection(field.length());
    row.addView(field, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
    Button submit = content.button("发送", true);
    row.addView(submit, new LinearLayout.LayoutParams(content.dp(72), content.dp(46)));
    content.addView(row);
    submit.setOnClickListener(v -> submit());
    field.setOnEditorActionListener((v, action, e) -> {
      if (action != EditorInfo.IME_ACTION_SEND) return false;
      submit();
      return true;
    });

    LayoutParams p = new LayoutParams(content.width(), LayoutParams.WRAP_CONTENT, LayoutParams.TYPE_APPLICATION_OVERLAY,
        LayoutParams.FLAG_NOT_TOUCH_MODAL | LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH, PixelFormat.TRANSLUCENT);
    p.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
    p.y = content.dp(12);
    p.setFitInsetsTypes(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
    p.softInputMode = LayoutParams.SOFT_INPUT_ADJUST_RESIZE | LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE;
    p.setTitle("Coo input");
    content.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> { if (panel == v) height(b - t + p.y); });
    try {
      windows.addView(content, p);
      panel = content;
      editor = field;
      send = submit;
      field.requestFocus();
      field.postDelayed(() -> { if (editor == field) showKeyboard(); }, 150);
    } catch (RuntimeException unavailable) {
      dismiss(true);
      notice("无法打开输入窗，请检查悬浮窗权限");
    }
  }

  private void showKeyboard() {
    InputMethodManager ime = context.getSystemService(InputMethodManager.class);
    if (ime != null && editor.hasWindowFocus()) ime.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT);
  }
  private void submit() {
    if (editor == null || pending != 0 || !body.floating.active(session)) return;
    if (!body.floating.allowed()) { body.floating.hide(); return; }
    String words = editor.getText().toString().trim();
    if (words.isEmpty()) return;
    pending = ++sequence;
    send.setEnabled(false);
    editor.setEnabled(false);
    main.postDelayed(timeout, 5000);
    try {
      body.host.emit("overlaySend", new JSONObject().put("session", session).put("id", pending)
          .put("text", words).put("voice", words.equals(spoken)));
    } catch (JSONException failed) { ack(pending, false); }
  }
  void ack(int id, boolean accepted) {
    if (pending == 0 || id != pending) return;
    main.removeCallbacks(timeout);
    pending = 0;
    if (accepted) { draft = spoken = ""; dismiss(false); }
    else {
      if (editor != null) { editor.setEnabled(true); send.setEnabled(true); editor.requestFocus(); }
      notice("未能确认发送，请检查连接，草稿已保留");
    }
  }
  void clear() {
    session = pending = 0;
    main.removeCallbacks(timeout);
    closeVoice();
    dismiss(false);
    draft = spoken = "";
  }
  private void dismiss(boolean keep) {
    if (panel == null) return;
    Panel old = panel;
    EditText field = editor;
    panel = null;
    editor = null;
    send = null;
    if (keep) draft = field.getText().toString();
    InputMethodManager ime = context.getSystemService(InputMethodManager.class);
    if (ime != null && field.hasWindowFocus()) ime.hideSoftInputFromWindow(field.getWindowToken(), 0);
    try { windows.removeViewImmediate(old); } catch (RuntimeException detached) { }
    height(0);
  }
  private void notice(String message) { Toast.makeText(body.app, message, Toast.LENGTH_SHORT).show(); }

  /** Shared compact chrome for the editor and the visible dictation activity. */
  static final class Panel extends LinearLayout {
    final int ink, muted;
    private final int fill;
    private final Runnable close;
    Panel(Context c, boolean dark, String title, Runnable close) {
      super(c);
      this.close = close;
      ink = dark ? 0xfff5f6fa : 0xff1b1724;
      muted = dark ? 0xffbebdc5 : 0xff5e606a;
      fill = dark ? 0xff34343b : 0xffeef0f5;
      setOrientation(VERTICAL);
      setPadding(dp(14), dp(8), dp(14), dp(13));
      setBackground(round(dark ? 0xff232329 : 0xffffffff, 22));
      setElevation(dp(10));
      LinearLayout header = new LinearLayout(c);
      header.setGravity(Gravity.CENTER_VERTICAL);
      TextView label = new TextView(c);
      label.setText(title);
      label.setTextColor(ink);
      label.setTextSize(16);
      label.setTypeface(null, Typeface.BOLD);
      header.addView(label, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
      Button dismiss = button("×", false);
      dismiss.setTextSize(21);
      dismiss.setContentDescription("关闭输入窗口");
      dismiss.setOnClickListener(v -> close.run());
      header.addView(dismiss, new LayoutParams(dp(44), dp(44)));
      addView(header);
    }
    int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    int width() { return Math.min(dp(420), getResources().getDisplayMetrics().widthPixels - dp(32)); }
    private GradientDrawable round(int color, int radius) {
      GradientDrawable shape = new GradientDrawable();
      shape.setColor(color);
      shape.setCornerRadius(dp(radius));
      return shape;
    }
    Button button(String text, boolean primary) {
      Button b = new Button(getContext());
      b.setText(text);
      b.setTextSize(15);
      b.setTextColor(primary ? 0xffffffff : ink);
      b.setMinWidth(0);
      b.setMinimumWidth(0);
      b.setPadding(0, 0, 0, 0);
      b.setBackground(round(primary ? 0xff006e55 : fill, 16));
      return b;
    }
    @Override public boolean dispatchTouchEvent(MotionEvent e) {
      if (e.getActionMasked() != MotionEvent.ACTION_OUTSIDE) return super.dispatchTouchEvent(e);
      post(close);
      return true;
    }
    @Override public boolean dispatchKeyEventPreIme(KeyEvent e) {
      if (e.getKeyCode() != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEventPreIme(e);
      if (e.getAction() == KeyEvent.ACTION_UP && !e.isCanceled()) post(close);
      return true;
    }
  }
}
