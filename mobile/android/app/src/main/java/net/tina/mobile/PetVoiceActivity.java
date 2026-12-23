package net.tina.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognizerIntent;
import android.widget.Toast;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.concurrent.ConcurrentHashMap;

/** Handles microphone permission grants, Android 14+ visible FGS elevation, or legacy speech input. */
public final class PetVoiceActivity extends Activity {
    private static final int RECOGNIZE = 108;
    private static final int REQUEST_MIC = 109;
    private static final int REQUEST_MIC_FGS = 110;
    private static final String EXTRA_MODE = "mode";
    private static final String EXTRA_PREPARE_SEQ = "prepare_seq";
    private static final String MODE_MIC_PERMISSION = "mic_permission";
    private static final String MODE_MIC_FGS_PREPARE = "mic_fgs_prepare";
    private static final ConcurrentHashMap<Integer, WeakReference<PetVoiceActivity>> PREPARE_INSTANCES =
            new ConcurrentHashMap<>();

    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean prepareMode;
    private int prepareSeq;
    private boolean awaitingPermission;
    private boolean activityResumed;
    private boolean prepareDispatched;
    private boolean prepareCompleted;
    private final Runnable prepareTimeout = () ->
            abortPrepare("录音服务准备超时，请打开 CooDock 主界面按住输入框录音");

    static void request(Context context) {
        try {
            context.startActivity(new Intent(context, PetVoiceActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS));
        } catch (RuntimeException error) {
            Toast.makeText(context, "无法打开语音输入，请检查手机的语音识别服务", Toast.LENGTH_SHORT).show();
        }
    }

    static void requestMicPermission(Context context) {
        try {
            context.startActivity(new Intent(context, PetVoiceActivity.class)
                    .putExtra(EXTRA_MODE, MODE_MIC_PERMISSION)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS));
        } catch (RuntimeException error) {
            Toast.makeText(context, "请先到系统设置中开启麦克风权限", Toast.LENGTH_SHORT).show();
        }
    }

    static boolean prepareMicrophoneFgs(Context context, int seq) {
        if (!PetOverlayService.isRunning()) return false;
        try {
            context.startActivity(new Intent(context, PetVoiceActivity.class)
                    .putExtra(EXTRA_MODE, MODE_MIC_FGS_PREPARE)
                    .putExtra(EXTRA_PREPARE_SEQ, seq)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS
                            | Intent.FLAG_ACTIVITY_NO_ANIMATION));
            return true;
        } catch (RuntimeException error) {
            return false;
        }
    }

    static void completePrepare(int seq, boolean granted, String reason) {
        WeakReference<PetVoiceActivity> ref = PREPARE_INSTANCES.remove(seq);
        PetVoiceActivity activity = ref == null ? null : ref.get();
        if (activity != null) {
            activity.onServicePrepareCompleted(granted, reason);
        }
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        String mode = getIntent().getStringExtra(EXTRA_MODE);
        if (MODE_MIC_FGS_PREPARE.equals(mode)) {
            if (state != null) {
                finishQuietly();
                return;
            }
            prepareMode = true;
            prepareSeq = getIntent().getIntExtra(EXTRA_PREPARE_SEQ, 0);
            PREPARE_INSTANCES.put(prepareSeq, new WeakReference<>(this));
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                awaitingPermission = true;
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_MIC_FGS);
            } else {
                main.postDelayed(prepareTimeout, 2500L);
            }
            return;
        }
        if (state != null) return;
        if (MODE_MIC_PERMISSION.equals(mode)) {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                notifyMicPermission(true);
                finish();
                return;
            }
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_MIC);
            return;
        }
        Intent recognize = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        recognize.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        recognize.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN");
        recognize.putExtra(RecognizerIntent.EXTRA_PROMPT, "说点什么…");
        try { startActivityForResult(recognize, RECOGNIZE); }
        catch (Exception unavailable) {
            Toast.makeText(this, "手机没有可用的听写服务，可点对话按钮使用输入法语音", Toast.LENGTH_LONG).show();
            finish();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        activityResumed = true;
        tryDispatchPrepare();
    }

    @Override protected void onPause() {
        activityResumed = false;
        super.onPause();
    }

    @Override protected void onDestroy() {
        main.removeCallbacks(prepareTimeout);
        if (prepareMode && !prepareCompleted && !isChangingConfigurations()) {
            abortPrepare("录音服务准备被中断，请重试或打开 CooDock 主界面录音");
        } else if (prepareMode) {
            PREPARE_INSTANCES.remove(prepareSeq);
        }
        super.onDestroy();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_MIC_FGS) {
            awaitingPermission = false;
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (!granted) {
                abortPrepare("需要麦克风权限才能在悬浮窗直接按住录发语音");
                return;
            }
            main.postDelayed(prepareTimeout, 2500L);
            tryDispatchPrepare();
            return;
        }
        if (requestCode != REQUEST_MIC) return;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (!granted) {
            Toast.makeText(this, "需要麦克风权限才能在悬浮窗直接按住录发语音", Toast.LENGTH_LONG).show();
        }
        notifyMicPermission(granted);
        finish();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != RECOGNIZE) return;
        if (result == RESULT_OK && data != null) {
            ArrayList<String> choices = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (choices != null && !choices.isEmpty()) deliver(choices.get(0));
        }
        finish();
    }

    private void tryDispatchPrepare() {
        if (!prepareMode || awaitingPermission || prepareDispatched || prepareCompleted || !activityResumed) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
        prepareDispatched = true;
        getWindow().getDecorView().post(this::dispatchFgsPrepare);
    }

    private void dispatchFgsPrepare() {
        if (prepareCompleted || isFinishing() || isDestroyed()) return;
        if (!PetOverlayService.isRunning()) {
            abortPrepare("悬浮窗服务已关闭，请先开启悬浮小人");
            return;
        }
        try {
            startService(new Intent(this, PetOverlayService.class)
                    .setAction(PetOverlayService.VOICE_FGS_PREPARE)
                    .putExtra(PetOverlayService.EXTRA_PREPARE_SEQ, prepareSeq));
        } catch (RuntimeException error) {
            abortPrepare("系统限制后台启动录音服务，请打开 CooDock 主界面按住输入框录音");
        }
    }

    private void onServicePrepareCompleted(boolean granted, String reason) {
        Runnable finishAction = () -> {
            prepareCompleted = true;
            main.removeCallbacks(prepareTimeout);
            PREPARE_INSTANCES.remove(prepareSeq);
            if (!isFinishing() && !isDestroyed()) finishQuietly();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) finishAction.run();
        else main.post(finishAction);
    }

    private void abortPrepare(String reason) {
        if (prepareCompleted) return;
        prepareCompleted = true;
        main.removeCallbacks(prepareTimeout);
        PREPARE_INSTANCES.remove(prepareSeq);
        if (PetOverlayService.isRunning()) {
            try {
                startService(new Intent(this, PetOverlayService.class)
                        .setAction(PetOverlayService.VOICE_FGS_ABORT)
                        .putExtra(PetOverlayService.EXTRA_PREPARE_SEQ, prepareSeq)
                        .putExtra(PetOverlayService.EXTRA_PREPARE_REASON, reason));
            } catch (RuntimeException ignored) { }
        }
        if (!isFinishing() && !isDestroyed()) finishQuietly();
    }

    private void finishQuietly() {
        finish();
        if (Build.VERSION.SDK_INT >= 34) {
            overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0);
        } else {
            overridePendingTransition(0, 0);
        }
    }

    private void notifyMicPermission(boolean granted) {
        if (!PetOverlayService.isRunning()) return;
        Intent result = new Intent(this, PetOverlayService.class)
                .setAction(PetOverlayService.VOICE_PERMISSION_RESULT)
                .putExtra(PetOverlayService.VOICE_PERMISSION_GRANTED, granted);
        startService(result);
    }

    private void deliver(String text) {
        if (!PetOverlayService.isRunning()) return;
        Intent deliver = new Intent(this, PetOverlayService.class).setAction(PetOverlayService.VOICE_RESULT)
                .putExtra(PetOverlayService.VOICE_TEXT, text);
        startService(deliver);
    }
}
