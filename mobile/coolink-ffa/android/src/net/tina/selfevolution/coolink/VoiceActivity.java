package net.tina.selfevolution.coolink;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.WindowManager.LayoutParams;
import android.widget.Button;
import android.widget.TextView;
import java.util.List;

/**
 * PetVoiceActivity's visible permission boundary and PetVoicePanel's hold /
 * slide-to-cancel gesture. CooLink speaks text, so the microphone belongs to
 * this small visible activity, never to the background connection service.
 */
public final class VoiceActivity extends Activity {
  private final Handler main = new Handler(Looper.getMainLooper());
  private final Runnable timeout = () -> fail("听写超时，请重试");
  private FloatingInput owner;
  private FloatingInput.Panel panel;
  private Button hold;
  private TextView status;
  private SpeechRecognizer recognizer;
  private boolean local, consent, requesting, pressed, cancel;
  private String result;

  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);
    Body body = Body.here();
    if (state != null || body == null || !body.floating.input.attach(this, getIntent().getIntExtra("ticket", 0))) {
      finish();
      return;
    }
    owner = body.floating.input;
    panel = new FloatingInput.Panel(this, body.dark, "语音输入", () -> close(null));
    status = new TextView(this);
    status.setTextColor(panel.muted);
    status.setTextSize(14);
    status.setGravity(Gravity.CENTER);
    status.setPadding(0, panel.dp(8), 0, panel.dp(10));
    panel.addView(status);
    hold = panel.button("按住说话", true);
    panel.addView(hold, new android.widget.LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, panel.dp(52)));
    Button type = panel.button("改用文字", false);
    type.setOnClickListener(v -> close(""));
    panel.addView(type, new android.widget.LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, panel.dp(44)));
    getWindow().addFlags(LayoutParams.FLAG_NOT_TOUCH_MODAL | LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH);
    getWindow().setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
    setContentView(panel);
    getWindow().setLayout(panel.width(), LayoutParams.WRAP_CONTENT);
    panel.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> {
      if (owner != null) owner.voiceHeight(this, b - t + panel.dp(12));
    });
    try {
      local = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(this);
      if (local || SpeechRecognizer.isRecognitionAvailable(this)) ready();
      else unavailable();
    } catch (RuntimeException error) { unavailable(); }
  }

  private void unavailable() {
    status.setText("没有可用的听写服务，可使用文字输入");
    hold.setEnabled(false);
  }

  @SuppressLint("ClickableViewAccessibility")
  private void ready() {
    hold.setOnClickListener(null);
    hold.setOnTouchListener(null);
    if (!local && !consent) {
      status.setText("本机未提供设备端听写。系统听写服务可能联网处理音频。");
      hold.setText("同意本次使用系统听写");
      hold.setOnClickListener(v -> { consent = true; ready(); });
    } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      status.setText("仅按住说话时使用麦克风");
      hold.setText("授权麦克风");
      hold.setOnClickListener(v -> {
        if (requesting) return;
        requesting = true;
        try { requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1); }
        catch (RuntimeException denied) { requesting = false; status.setText("无法申请麦克风权限"); }
      });
    } else {
      status.setText((local ? "设备端听写" : "系统听写") + " · 上滑取消 · 最长 60 秒");
      hold.setText("按住说话，松开核对文字");
      hold.setOnTouchListener((v, e) -> touch(e));
    }
  }

  @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] grants) {
    super.onRequestPermissionsResult(code, permissions, grants);
    if (code != 1 || owner == null) return;
    requesting = false;
    ready();
    if (grants.length == 0 || grants[0] != PackageManager.PERMISSION_GRANTED) status.setText("麦克风未授权，可使用文字输入");
  }

  private boolean touch(MotionEvent event) {
    switch (event.getActionMasked()) {
      case MotionEvent.ACTION_DOWN:
        if (recognizer == null && !pressed && owner != null && hasWindowFocus()) begin();
        break;
      case MotionEvent.ACTION_MOVE:
        if (pressed) {
          cancel = event.getY() < -panel.dp(44);
          hold.setText(cancel ? "松开取消" : "松开核对文字");
        }
        break;
      case MotionEvent.ACTION_UP:
        if (!pressed) break;
        pressed = false;
        if (cancel || event.getY() < -panel.dp(44)) fail("已取消");
        else if (result != null) close(result);
        else if (recognizer != null) {
          hold.setText("正在听写…");
          main.removeCallbacks(timeout);
          main.postDelayed(timeout, 5000);
          try { recognizer.stopListening(); } catch (RuntimeException error) { fail("听写中断，请重试"); }
        }
        break;
      case MotionEvent.ACTION_POINTER_DOWN:
      case MotionEvent.ACTION_CANCEL:
        fail("已取消");
        break;
    }
    return true;
  }

  private void begin() {
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { ready(); return; }
    pressed = true;
    cancel = false;
    result = null;
    hold.setText("正在听，松开核对文字");
    main.postDelayed(timeout, 60000);
    try {
      SpeechRecognizer r = recognizer = local && Build.VERSION.SDK_INT >= 31
          ? SpeechRecognizer.createOnDeviceSpeechRecognizer(this) : SpeechRecognizer.createSpeechRecognizer(this);
      r.setRecognitionListener(new RecognitionListener() {
        @Override public void onResults(Bundle b) {
          if (recognizer != r) return;
          List<String> choices = b == null ? null : b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
          String text = choices == null || choices.isEmpty() || choices.get(0) == null ? "" : choices.get(0).trim();
          if (text.isEmpty()) { fail("没有听清，请重试"); return; }
          release();
          if (pressed) { result = text; hold.setText(cancel ? "松开取消" : "已听清，松开核对文字"); }
          else close(text);
        }
        @Override public void onError(int error) { if (recognizer == r) fail("听写不可用或没有听清，可重试或改用文字"); }
        @Override public void onPartialResults(Bundle b) { }
        @Override public void onReadyForSpeech(Bundle b) { }
        @Override public void onBeginningOfSpeech() { }
        @Override public void onRmsChanged(float v) { }
        @Override public void onBufferReceived(byte[] bytes) { }
        @Override public void onEndOfSpeech() { }
        @Override public void onEvent(int type, Bundle b) { }
      });
      r.startListening(new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
          .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN")
          .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true));
    } catch (RuntimeException unavailable) { fail("无法开始听写，请检查权限或改用文字"); }
  }

  private void release() {
    SpeechRecognizer r = recognizer;
    recognizer = null;
    if (r != null) {
      try { r.cancel(); } catch (RuntimeException ignored) { }
      try { r.destroy(); } catch (RuntimeException ignored) { }
    }
  }
  private void reset() {
    main.removeCallbacks(timeout);
    pressed = cancel = false;
    result = null;
    release();
  }
  private void fail(String message) {
    reset();
    if (owner != null) { ready(); status.setText(message); }
  }
  void close(String words) {
    reset();
    FloatingInput target = owner;
    owner = null;
    finish();
    if (target != null) target.endVoice(this, words);
  }
  @Override public boolean onTouchEvent(MotionEvent e) {
    if (e.getActionMasked() == MotionEvent.ACTION_OUTSIDE) { close(null); return true; }
    return super.onTouchEvent(e);
  }
  @Override public void onWindowFocusChanged(boolean focused) {
    super.onWindowFocusChanged(focused);
    if (!focused && (pressed || recognizer != null)) fail("听写已停止");
  }
  @Override protected void onPause() {
    if (pressed || recognizer != null) fail("听写已停止");
    super.onPause();
  }
  @Override protected void onStop() {
    if (owner != null && !requesting) close(null);
    super.onStop();
  }
  @Override protected void onDestroy() {
    reset();
    if (owner != null) owner.endVoice(this, null);
    owner = null;
    super.onDestroy();
  }
}
