package net.tina.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.lang.ref.WeakReference;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;

/** Native floating hold-to-talk voice recorder over any app, sending AAC .m4a directly. */
final class PetVoicePanel {
    interface MicFgsController {
        boolean setMicrophoneActive(boolean active);
        boolean requestMicrophoneElevation(int prepareSeq);
    }

    private static final String LOG_TAG = "PetVoicePanel";
    private static final int MAX_DURATION_MS = 60_000;
    private static final int MIN_DURATION_MS = 550;
    private static final long FGS_PREPARE_TIMEOUT_MS = 3000L;
    private static final long IDLE_FGS_GRACE_MS = 8000L;
    private static final String PENDING_DIR_NAME = "coo-pet-voice-pending";
    private static final String PENDING_PREFS_NAME = "coo_pet_voice_pending";
    private static final String KEY_PENDING_FILE_PATH = "file_path";
    private static final String KEY_PENDING_ENDPOINT = "target_endpoint";
    private static final String KEY_PENDING_MAX_DURATION = "max_duration_reached";
    private static final String KEY_PENDING_ERROR = "error_message";

    // Process-wide coordination across panel lifecycles; holds only lock/paths and weak panel refs.
    private static final Object PENDING_RETRY_LOCK = new Object();
    private static final Set<String> IN_FLIGHT_FILES = new HashSet<>();
    private static final List<WeakReference<PetVoicePanel>> ACTIVE_PANELS = new ArrayList<>();
    private static long nextPendingGeneration = 0L;
    private static long currentPersistedGeneration = 0L;
    private static long latestClearOrDiscardGeneration = 0L;

    private final Context context;
    private final Context appContext;
    private final WindowManager manager;
    private final Settings settings;
    private final LocalStore store;
    private final MobileRuntime runtime;
    private final MicFgsController fgsController;
    private final SharedPreferences pendingPrefs;
    private final Handler main = new Handler(Looper.getMainLooper());

    View panel;
    private Button voiceToggle;
    private Button voiceProfileToggle;
    private TextView statusText;
    private Button holdButton;
    private GradientDrawable holdBackground;
    private LinearLayout retryRow;
    private Button retryButton;
    private Button discardButton;
    private CooPalette palette;

    private MediaRecorder recorder;
    private File recordingFile;
    private String recordingEndpoint;
    private boolean recordingActive;
    private boolean cancelling;
    private long recordingStartedAt;
    private int peakAmplitude;
    private long nextRecordingSessionId;
    private long activeRecordingSessionId;
    private Runnable maxDurationWatchdog;

    private boolean holdTouchPressed;
    private boolean awaitingFgsPrepare;
    private int nextPrepareSeq;
    private int activePrepareSeq;
    private boolean micFgsElevatedIdle;
    private String transientStatusMessage;

    private File pendingRetryFile;
    private String pendingRetryEndpoint;
    private String pendingRetryError;
    private boolean pendingRetryMaxDuration;
    private boolean pendingRetryInMemoryFallback;
    private boolean enqueueInFlight;
    private volatile boolean destroyed;

    private final Runnable timerTick = new Runnable() {
        @Override public void run() {
            if (!recordingActive || panel == null) return;
            if (recorder != null) {
                try {
                    int amp = recorder.getMaxAmplitude();
                    if (amp > peakAmplitude) peakAmplitude = amp;
                } catch (RuntimeException ignored) {}
            }
            updateRecordingLabel();
            main.postDelayed(this, 250L);
        }
    };

    private final Runnable fgsPrepareTimeout = this::onFgsPrepareTimeout;

    private final Runnable idleFgsDowngrade = this::onIdleFgsDowngrade;

    private final SharedPreferences.OnSharedPreferenceChangeListener pendingPrefsListener =
            (prefs, key) -> onPendingPrefsChanged();
    private final SharedPreferences.OnSharedPreferenceChangeListener voiceMuteListener =
            (prefs, key) -> {
                if (key == null
                        || Settings.KEY_VOICE_ALERT_MUTED.equals(key)
                        || Settings.KEY_VOICE_PROFILE.equals(key)) {
                    main.post(this::refreshVoiceToggle);
                }
            };

    static boolean isAnyEnqueueInFlight() {
        synchronized (PENDING_RETRY_LOCK) {
            return !IN_FLIGHT_FILES.isEmpty();
        }
    }

    static boolean isFileInFlight(File file) {
        if (file == null) return false;
        String path = file.getAbsolutePath();
        synchronized (PENDING_RETRY_LOCK) {
            return IN_FLIGHT_FILES.contains(path);
        }
    }

    private static void registerActivePanel(PetVoicePanel instance) {
        if (instance == null) return;
        synchronized (PENDING_RETRY_LOCK) {
            Iterator<WeakReference<PetVoicePanel>> it = ACTIVE_PANELS.iterator();
            while (it.hasNext()) {
                PetVoicePanel existing = it.next().get();
                if (existing == null || existing.destroyed || existing == instance) {
                    it.remove();
                }
            }
            ACTIVE_PANELS.add(new WeakReference<>(instance));
        }
    }

    private static void unregisterActivePanel(PetVoicePanel instance) {
        synchronized (PENDING_RETRY_LOCK) {
            Iterator<WeakReference<PetVoicePanel>> it = ACTIVE_PANELS.iterator();
            while (it.hasNext()) {
                PetVoicePanel existing = it.next().get();
                if (existing == null || existing.destroyed || existing == instance) {
                    it.remove();
                }
            }
        }
    }

    private static void notifyActivePanelsEnqueueFinished() {
        List<PetVoicePanel> alive = new ArrayList<>();
        synchronized (PENDING_RETRY_LOCK) {
            Iterator<WeakReference<PetVoicePanel>> it = ACTIVE_PANELS.iterator();
            while (it.hasNext()) {
                PetVoicePanel active = it.next().get();
                if (active == null || active.destroyed) {
                    it.remove();
                } else {
                    alive.add(active);
                }
            }
        }
        for (PetVoicePanel active : alive) {
            active.onAnyProcessEnqueueFinished();
        }
    }

    private void onAnyProcessEnqueueFinished() {
        main.post(() -> {
            if (destroyed) return;
            if (!isAnyEnqueueInFlight()) {
                enqueueInFlight = false;
            }
            if (!recordingActive) {
                restorePersistedPendingRetry();
                refreshIdleStatus();
            }
        });
    }

    private void onPendingPrefsChanged() {
        main.post(() -> {
            if (destroyed || recordingActive) return;
            restorePersistedPendingRetry();
            refreshIdleStatus();
        });
    }

    private void onFgsPrepareTimeout() {
        if (!awaitingFgsPrepare) return;
        awaitingFgsPrepare = false;
        activePrepareSeq = 0;
        holdTouchPressed = false;
        fgsController.setMicrophoneActive(false);
        onElevationFailed("系统未响应麦克风服务请求，请打开 CooDock 主界面按住输入框录音");
    }

    private void onIdleFgsDowngrade() {
        if (!micFgsElevatedIdle || recordingActive || awaitingFgsPrepare) return;
        micFgsElevatedIdle = false;
        fgsController.setMicrophoneActive(false);
        refreshIdleStatus();
    }

    PetVoicePanel(Context context, WindowManager manager, Settings settings, LocalStore store,
                  MobileRuntime runtime, MicFgsController fgsController) {
        this.context = context;
        Context app = context.getApplicationContext();
        this.appContext = app != null ? app : context;
        this.manager = manager;
        this.settings = settings;
        this.store = store;
        this.runtime = runtime;
        this.fgsController = fgsController != null ? fgsController : new MicFgsController() {
            @Override public boolean setMicrophoneActive(boolean active) { return !active; }
            @Override public boolean requestMicrophoneElevation(int prepareSeq) { return false; }
        };
        this.pendingPrefs = this.appContext.getSharedPreferences(PENDING_PREFS_NAME, Context.MODE_PRIVATE);
        this.pendingPrefs.registerOnSharedPreferenceChangeListener(pendingPrefsListener);
        this.settings.registerVoiceMuteListener(voiceMuteListener);
        restorePersistedPendingRetry();
        registerActivePanel(this);
    }

    @SuppressLint("ClickableViewAccessibility")
    void show() {
        if (destroyed) return;
        restorePersistedPendingRetry();
        if (panel != null) {
            refreshVoiceToggle();
            refreshIdleStatus();
            return;
        }
        palette = CooAppearance.palette(context);
        LinearLayout content = new LinearLayout(context);
        content.setTag("coo-pet-voice-panel");
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(16), dp(12), dp(16), dp(14));
        GradientDrawable background = new GradientDrawable();
        background.setColor(palette.panel);
        background.setCornerRadius(dp(22));
        background.setStroke(dp(1), palette.divider);
        content.setBackground(background);
        content.setElevation(dp(12));

        LinearLayout header = new LinearLayout(context);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(context);
        title.setText("按住录发语音");
        title.setTextSize(15);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setTextColor(palette.ink);
        header.addView(title, new LinearLayout.LayoutParams(0, dp(36), 1));

        voiceToggle = PetVoiceToggleHelper.create(context, palette, settings, runtime);
        header.addView(voiceToggle, PetVoiceToggleHelper.layoutParams(context, 36));

        voiceProfileToggle = PetVoiceToggleHelper.createVoiceProfileToggle(context, palette, settings, runtime);
        header.addView(voiceProfileToggle, PetVoiceToggleHelper.layoutParams(context, 36));

        Button close = new Button(context);
        close.setTag("coo-pet-voice-close");
        close.setText("×");
        close.setTextSize(20);
        close.setTextColor(palette.ink);
        close.setAllCaps(false);
        close.setMinWidth(0);
        close.setMinimumWidth(0);
        close.setPadding(0, 0, 0, 0);
        GradientDrawable closeBg = new GradientDrawable();
        closeBg.setColor(palette.drawer);
        closeBg.setCornerRadius(dp(18));
        close.setBackground(closeBg);
        close.setContentDescription("关闭语音录音窗");
        close.setOnClickListener(v -> dismiss());
        header.addView(close, new LinearLayout.LayoutParams(dp(38), dp(36)));
        content.addView(header);

        statusText = new TextView(context);
        statusText.setTextSize(13);
        statusText.setTextColor(palette.muted);
        statusText.setGravity(Gravity.CENTER_HORIZONTAL);
        statusText.setPadding(0, dp(4), 0, dp(10));
        content.addView(statusText, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        holdButton = new Button(context);
        holdButton.setTag("coo-pet-voice-hold");
        holdButton.setAllCaps(false);
        holdButton.setTextSize(15);
        holdButton.setTypeface(null, android.graphics.Typeface.BOLD);
        holdButton.setTextColor(palette.onAccent);
        holdBackground = new GradientDrawable();
        holdBackground.setColor(palette.accent);
        holdBackground.setCornerRadius(dp(18));
        holdButton.setBackground(holdBackground);
        holdButton.setOnTouchListener((v, event) -> handleHoldTouch(event));
        content.addView(holdButton, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(52)));

        retryRow = new LinearLayout(context);
        retryRow.setOrientation(LinearLayout.HORIZONTAL);
        retryRow.setVisibility(View.GONE);

        retryButton = new Button(context);
        retryButton.setTag("coo-pet-voice-retry");
        retryButton.setText("发送失败，点此重试");
        retryButton.setAllCaps(false);
        retryButton.setTextSize(14);
        retryButton.setTypeface(null, android.graphics.Typeface.BOLD);
        retryButton.setTextColor(palette.onAccent);
        GradientDrawable retryBg = new GradientDrawable();
        retryBg.setColor(palette.accent);
        retryBg.setCornerRadius(dp(18));
        retryButton.setBackground(retryBg);
        retryButton.setOnClickListener(v -> retryPendingEnqueue());
        LinearLayout.LayoutParams retryLp = new LinearLayout.LayoutParams(0, dp(48), 1f);
        retryLp.setMargins(0, 0, dp(8), 0);
        retryRow.addView(retryButton, retryLp);

        discardButton = new Button(context);
        discardButton.setTag("coo-pet-voice-discard");
        discardButton.setText("放弃");
        discardButton.setAllCaps(false);
        discardButton.setTextSize(14);
        discardButton.setTextColor(palette.ink);
        GradientDrawable discardBg = new GradientDrawable();
        discardBg.setColor(palette.drawer);
        discardBg.setCornerRadius(dp(18));
        discardBg.setStroke(dp(1), palette.divider);
        discardButton.setBackground(discardBg);
        discardButton.setOnClickListener(v -> discardPendingRetry());
        retryRow.addView(discardButton, new LinearLayout.LayoutParams(dp(84), dp(48)));
        content.addView(retryRow, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        int width = Math.min(dp(320), context.getResources().getDisplayMetrics().widthPixels - dp(32));
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                Math.max(dp(220), width),
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        params.y = dp(24);
        try {
            manager.addView(content, params);
            panel = content;
            refreshVoiceToggle();
            refreshIdleStatus();
        } catch (RuntimeException unavailable) {
            Toast.makeText(context, "无法打开悬浮录音窗，请检查悬浮窗权限", Toast.LENGTH_SHORT).show();
        }
    }

    void onPermissionResult(boolean granted) {
        if (destroyed || panel == null) return;
        transientStatusMessage = null;
        refreshIdleStatus();
        if (granted) {
            Toast.makeText(appContext, "麦克风已授权，按住按钮即可录发语音", Toast.LENGTH_SHORT).show();
        }
    }

    void onMicrophoneFgsPrepared(int seq, boolean granted, String reason) {
        if (!awaitingFgsPrepare || seq != activePrepareSeq) {
            if (granted && !recordingActive && !awaitingFgsPrepare) {
                fgsController.setMicrophoneActive(false);
            }
            return;
        }
        awaitingFgsPrepare = false;
        activePrepareSeq = 0;
        main.removeCallbacks(fgsPrepareTimeout);

        if (destroyed) {
            holdTouchPressed = false;
            fgsController.setMicrophoneActive(false);
            return;
        }
        if (!granted) {
            holdTouchPressed = false;
            fgsController.setMicrophoneActive(false);
            onElevationFailed(reason);
            return;
        }
        if (panel == null) {
            holdTouchPressed = false;
            fgsController.setMicrophoneActive(false);
            return;
        }
        if (!holdTouchPressed || cancelling) {
            if (cancelling) {
                cancelling = false;
                fgsController.setMicrophoneActive(false);
                refreshIdleStatus();
                return;
            }
            micFgsElevatedIdle = true;
            transientStatusMessage = "录音服务已就绪，请按住说话";
            main.removeCallbacks(idleFgsDowngrade);
            main.postDelayed(idleFgsDowngrade, IDLE_FGS_GRACE_MS);
            refreshIdleStatus();
            return;
        }
        String snapshotEndpoint = snapshotTargetEndpoint();
        if (snapshotEndpoint.isEmpty()) {
            holdTouchPressed = false;
            fgsController.setMicrophoneActive(false);
            Toast.makeText(context, "请先在 CooDock 连接后再发送语音", Toast.LENGTH_SHORT).show();
            refreshIdleStatus();
            return;
        }
        startRecorderWithSnapshot(snapshotEndpoint);
    }

    void suspend() {
        cancelActiveIfAny();
        resetTransientPrepareState();
        fgsController.setMicrophoneActive(false);
        dismiss();
    }

    void dismiss() {
        cancelActiveIfAny();
        resetTransientPrepareState();
        main.removeCallbacks(timerTick);
        cancelMaxDurationWatchdog();
        fgsController.setMicrophoneActive(false);
        View current = panel;
        panel = null;
        statusText = null;
        holdButton = null;
        holdBackground = null;
        retryRow = null;
        retryButton = null;
        discardButton = null;
        if (current != null) {
            try { manager.removeView(current); } catch (Exception ignored) { }
        }
        voiceToggle = null;
        voiceProfileToggle = null;
    }

    private void refreshVoiceToggle() {
        if (destroyed || panel == null || palette == null) return;
        if (voiceToggle != null) {
            PetVoiceToggleHelper.applyStyle(voiceToggle, context, palette, settings.voiceAlertMuted());
        }
        if (voiceProfileToggle != null) {
            PetVoiceToggleHelper.applyVoiceProfileStyle(voiceProfileToggle, context, palette, settings.voiceProfile());
        }
    }

    void destroy() {
        destroyed = true;
        unregisterActivePanel(this);
        pendingPrefs.unregisterOnSharedPreferenceChangeListener(pendingPrefsListener);
        settings.unregisterVoiceMuteListener(voiceMuteListener);
        dismiss();
    }

    private void cancelActiveIfAny() {
        if (recordingActive && activeRecordingSessionId != 0L) {
            cancelRecording(activeRecordingSessionId, false);
        }
    }

    private void resetTransientPrepareState() {
        holdTouchPressed = false;
        awaitingFgsPrepare = false;
        activePrepareSeq = 0;
        micFgsElevatedIdle = false;
        cancelling = false;
        main.removeCallbacks(fgsPrepareTimeout);
        main.removeCallbacks(idleFgsDowngrade);
    }

    private boolean isEnqueueBusy() {
        return enqueueInFlight || isFileInFlight(pendingRetryFile) || isAnyEnqueueInFlight();
    }

    private boolean handleHoldTouch(MotionEvent event) {
        if (destroyed || isEnqueueBusy() || hasValidPendingRetry()) return false;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                holdTouchPressed = true;
                cancelling = false;
                transientStatusMessage = null;
                micFgsElevatedIdle = false;
                main.removeCallbacks(idleFgsDowngrade);
                return beginHoldRecordingFlow();
            case MotionEvent.ACTION_MOVE:
                if (!recordingActive && !awaitingFgsPrepare) return false;
                boolean wantCancel = event.getY() < -dp(44);
                if (wantCancel != cancelling) {
                    cancelling = wantCancel;
                    if (recordingActive) updateRecordingLabel();
                    else updatePreparingLabel();
                }
                return true;
            case MotionEvent.ACTION_UP:
                holdTouchPressed = false;
                if (awaitingFgsPrepare) {
                    return true;
                }
                if (!recordingActive || activeRecordingSessionId == 0L) {
                    if (!isEnqueueBusy() && !hasValidPendingRetry()) refreshIdleStatus();
                    return true;
                }
                long sessionId = activeRecordingSessionId;
                if (cancelling) {
                    cancelRecording(sessionId, true);
                } else {
                    finishRecording(sessionId, false);
                }
                return true;
            case MotionEvent.ACTION_CANCEL:
                holdTouchPressed = false;
                if (awaitingFgsPrepare) {
                    return true;
                }
                if (recordingActive && activeRecordingSessionId != 0L) {
                    cancelRecording(activeRecordingSessionId, false);
                } else if (!isEnqueueBusy() && !hasValidPendingRetry()) {
                    refreshIdleStatus();
                }
                return true;
            default:
                return false;
        }
    }

    private boolean beginHoldRecordingFlow() {
        if (destroyed || isEnqueueBusy() || hasValidPendingRetry()) return false;
        if (recordingActive || awaitingFgsPrepare) return true;
        if (!settings.chatMediaAllowed()) {
            holdTouchPressed = false;
            Toast.makeText(context, "此会话当前仅支持文字；语音未加入发送队列", Toast.LENGTH_SHORT).show();
            return false;
        }
        String snapshotEndpoint = snapshotTargetEndpoint();
        if (snapshotEndpoint.isEmpty()) {
            holdTouchPressed = false;
            Toast.makeText(context, "请先在 CooDock 连接后再发送语音", Toast.LENGTH_SHORT).show();
            return false;
        }
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            holdTouchPressed = false;
            Toast.makeText(context, "需要麦克风权限才能直接录发语音", Toast.LENGTH_SHORT).show();
            PetVoiceActivity.requestMicPermission(context);
            return false;
        }
        if (fgsController.setMicrophoneActive(true)) {
            return startRecorderWithSnapshot(snapshotEndpoint);
        }
        // Android 14+ denied background microphone FGS promotion: elevate through a visible Activity first.
        final int seq = ++nextPrepareSeq;
        activePrepareSeq = seq;
        awaitingFgsPrepare = true;
        updatePreparingLabel();
        main.removeCallbacks(fgsPrepareTimeout);
        main.postDelayed(fgsPrepareTimeout, FGS_PREPARE_TIMEOUT_MS);
        if (!fgsController.requestMicrophoneElevation(seq)) {
            awaitingFgsPrepare = false;
            activePrepareSeq = 0;
            holdTouchPressed = false;
            main.removeCallbacks(fgsPrepareTimeout);
            fgsController.setMicrophoneActive(false);
            onElevationFailed("系统限制后台启动录音授权页，请打开 CooDock 主界面按住输入框录音");
            return false;
        }
        return true;
    }

    private void onElevationFailed(String reason) {
        String message = (reason == null || reason.trim().isEmpty())
                ? "后台录音受系统限制，请打开 CooDock 主界面按住输入框录音"
                : reason.trim();
        transientStatusMessage = message;
        settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL);
        refreshIdleStatus();
        Toast.makeText(context, message, Toast.LENGTH_LONG).show();
    }

    private String snapshotTargetEndpoint() {
        try {
            String endpoint = settings.endpoint();
            if (endpoint == null || endpoint.trim().isEmpty()) return "";
            Settings.Connection conn = settings.chatConnection();
            if (conn == null || conn.endpoint == null || conn.endpoint.trim().isEmpty()) return "";
            return endpoint.trim();
        } catch (Exception unavailable) {
            return "";
        }
    }

    private boolean startRecorderWithSnapshot(String snapshotEndpoint) {
        if (recordingActive) return true;
        File tempFile = null;
        MediaRecorder tempRecorder = null;
        final long sessionId = ++nextRecordingSessionId;
        try {
            File pendingDir = new File(appContext.getFilesDir(), PENDING_DIR_NAME);
            if (!pendingDir.isDirectory() && !pendingDir.mkdirs()) {
                throw new IllegalStateException("VOICE_PENDING_DIR_FAILED");
            }
            tempFile = File.createTempFile("coo-pet-voice-", ".m4a", pendingDir);
            tempRecorder = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(context) : new MediaRecorder();
            tempRecorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            tempRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            tempRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            tempRecorder.setAudioSamplingRate(16000);
            tempRecorder.setAudioEncodingBitRate(64000);
            tempRecorder.setOutputFile(tempFile.getAbsolutePath());
            tempRecorder.setMaxDuration(MAX_DURATION_MS);
            tempRecorder.setOnInfoListener((mr, what, extra) -> {
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                    main.post(() -> handleMaxDurationReached(sessionId));
                }
            });
            NativeBridgeOwner.stopSpeakingIfRunning();
            peakAmplitude = 0;
            tempRecorder.prepare();
            tempRecorder.start();
            recorder = tempRecorder;
            recordingFile = tempFile;
            recordingEndpoint = snapshotEndpoint;
            recordingActive = true;
            activeRecordingSessionId = sessionId;
            recordingStartedAt = SystemClock.elapsedRealtime();
            tempRecorder = null;
            tempFile = null;
            updateRecordingLabel();
            main.removeCallbacks(timerTick);
            main.postDelayed(timerTick, 250L);
            scheduleMaxDurationWatchdog(sessionId);
            settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.OK);
            return true;
        } catch (Exception error) {
            settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL);
            if (tempRecorder != null) {
                try { tempRecorder.reset(); } catch (Exception ignored) { }
                try { tempRecorder.release(); } catch (Exception ignored) { }
            }
            if (tempFile != null) {
                tempFile.delete();
            }
            if (recorder != null) {
                try { recorder.reset(); } catch (Exception ignored) { }
                try { recorder.release(); } catch (Exception ignored) { }
                recorder = null;
            }
            if (recordingFile != null) {
                recordingFile.delete();
                recordingFile = null;
            }
            recordingEndpoint = null;
            recordingActive = false;
            activeRecordingSessionId = 0L;
            holdTouchPressed = false;
            cancelMaxDurationWatchdog();
            fgsController.setMicrophoneActive(false);
            refreshIdleStatus();
            Toast.makeText(context, "无法开始录音，请检查麦克风权限或占用情况", Toast.LENGTH_SHORT).show();
            return false;
        }
    }

    private void scheduleMaxDurationWatchdog(long sessionId) {
        cancelMaxDurationWatchdog();
        maxDurationWatchdog = () -> handleMaxDurationReached(sessionId);
        main.postDelayed(maxDurationWatchdog, MAX_DURATION_MS + 1500L);
    }

    private void cancelMaxDurationWatchdog() {
        if (maxDurationWatchdog != null) {
            main.removeCallbacks(maxDurationWatchdog);
            maxDurationWatchdog = null;
        }
    }

    private void handleMaxDurationReached(long sessionId) {
        if (sessionId == 0L || !recordingActive || activeRecordingSessionId != sessionId) return;
        if (cancelling) {
            cancelRecording(sessionId, true);
        } else {
            finishRecording(sessionId, true);
        }
    }

    private void cancelRecording(long sessionId, boolean notifyUser) {
        if (sessionId == 0L || activeRecordingSessionId != sessionId) return;
        activeRecordingSessionId = 0L;
        recordingActive = false;
        cancelling = false;
        holdTouchPressed = false;
        peakAmplitude = 0;
        main.removeCallbacks(timerTick);
        cancelMaxDurationWatchdog();
        MediaRecorder active = recorder;
        File file = recordingFile;
        recorder = null;
        recordingFile = null;
        recordingEndpoint = null;
        try {
            if (active != null) {
                try { active.stop(); } catch (Exception ignored) { }
                finally { try { active.release(); } catch (Exception ignored) { } }
            }
        } finally {
            fgsController.setMicrophoneActive(false);
        }
        if (file != null) file.delete();
        refreshIdleStatus();
        if (notifyUser) Toast.makeText(context, "已取消发送语音", Toast.LENGTH_SHORT).show();
    }

    private void finishRecording(long sessionId, boolean maxDurationReached) {
        if (sessionId == 0L || activeRecordingSessionId != sessionId) return;
        activeRecordingSessionId = 0L;
        recordingActive = false;
        cancelling = false;
        holdTouchPressed = false;
        main.removeCallbacks(timerTick);
        cancelMaxDurationWatchdog();
        long elapsedMs = SystemClock.elapsedRealtime() - recordingStartedAt;
        MediaRecorder active = recorder;
        File file = recordingFile;
        String targetEndpoint = recordingEndpoint;
        recorder = null;
        recordingFile = null;
        recordingEndpoint = null;
        if (active != null) {
            try {
                int amp = active.getMaxAmplitude();
                if (amp > peakAmplitude) peakAmplitude = amp;
            } catch (RuntimeException ignored) {}
        }
        int finalPeakAmp = peakAmplitude;
        peakAmplitude = 0;
        boolean stopOk = false;
        try {
            if (active != null) {
                try {
                    active.stop();
                    stopOk = true;
                } catch (RuntimeException stopError) {
                    stopOk = false;
                } finally {
                    try { active.release(); } catch (Exception ignored) { }
                }
            }
        } finally {
            fgsController.setMicrophoneActive(false);
        }
        if (file == null || (!stopOk && !maxDurationReached) || (!maxDurationReached && elapsedMs < MIN_DURATION_MS)) {
            if (file != null) file.delete();
            refreshIdleStatus();
            Toast.makeText(context, "说话时间太短", Toast.LENGTH_SHORT).show();
            return;
        }
        int audioMode = NativeSurfaceServer.currentAudioMode(appContext);
        boolean btConnected = NativeBridgeOwner.isBluetoothAudioOutputConnected(appContext);
        boolean silent = MicAndNotifyPolicy.isSilentRecording(elapsedMs, finalPeakAmp);
        settings.diagnostics().recordRecordingResult(elapsedMs, finalPeakAmp, audioMode, btConnected, silent);
        if (silent) {
            file.delete();
            transientStatusMessage = MicAndNotifyPolicy.SILENT_RECORDING_MESSAGE;
            refreshIdleStatus();
            Toast.makeText(context, MicAndNotifyPolicy.SILENT_RECORDING_MESSAGE, Toast.LENGTH_LONG).show();
            return;
        }
        if (targetEndpoint == null || targetEndpoint.trim().isEmpty()) {
            file.delete();
            refreshIdleStatus();
            Toast.makeText(context, "录音目标连接无效，语音未发送", Toast.LENGTH_SHORT).show();
            return;
        }
        enqueueRecordedFile(file, targetEndpoint, maxDurationReached, maxDurationReached);
    }

    private void enqueueRecordedFile(File file, String targetEndpoint, boolean maxDurationReached,
                                     boolean allowFinalizeWait) {
        if (file == null || targetEndpoint == null || targetEndpoint.trim().isEmpty()) {
            refreshIdleStatus();
            return;
        }
        final String filePath = file.getAbsolutePath();
        final long enqueueGeneration;
        synchronized (PENDING_RETRY_LOCK) {
            if (IN_FLIGHT_FILES.contains(filePath)) {
                enqueueInFlight = true;
                if (Looper.myLooper() == Looper.getMainLooper()) {
                    refreshIdleStatus();
                } else {
                    main.post(this::refreshIdleStatus);
                }
                return;
            }
            IN_FLIGHT_FILES.add(filePath);
            enqueueGeneration = ++nextPendingGeneration;
        }
        enqueueInFlight = true;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            refreshIdleStatus();
        } else {
            main.post(this::refreshIdleStatus);
        }
        new Thread(() -> {
            Runnable uiFollowUp = null;
            try {
                uiFollowUp = runEnqueueOnWorker(
                        file, targetEndpoint, maxDurationReached, allowFinalizeWait, enqueueGeneration);
            } finally {
                synchronized (PENDING_RETRY_LOCK) {
                    IN_FLIGHT_FILES.remove(filePath);
                }
                if (uiFollowUp != null) {
                    main.post(uiFollowUp);
                }
                notifyActivePanelsEnqueueFinished();
            }
        }, "coo-pet-voice-send").start();
    }

    private Runnable runEnqueueOnWorker(File file, String targetEndpoint, boolean maxDurationReached,
                                        boolean allowFinalizeWait, long enqueueGeneration) {
        if (!file.isFile()) {
            clearPersistedPendingRetryIfMatches(file, enqueueGeneration);
            return () -> {
                if (!isAnyEnqueueInFlight()) enqueueInFlight = false;
                clearRetryStateIfMatches(file);
                if (!destroyed) {
                    refreshIdleStatus();
                    Toast.makeText(appContext, "录音文件已不存在", Toast.LENGTH_SHORT).show();
                }
            };
        }
        boolean valid = MediaStore.awaitValidRecordedAudio(file, allowFinalizeWait);
        if (!valid) {
            deleteFileQuietly(file);
            clearPersistedPendingRetryIfMatches(file, enqueueGeneration);
            return () -> {
                if (!isAnyEnqueueInFlight()) enqueueInFlight = false;
                clearRetryStateIfMatches(file);
                if (!destroyed) {
                    refreshIdleStatus();
                    Toast.makeText(appContext, maxDurationReached ? "60 秒录音未正常封口，音频无效" : "说话时间太短或录音无效", Toast.LENGTH_SHORT).show();
                }
            };
        }
        final byte[] bytes;
        try {
            bytes = Files.readAllBytes(file.toPath());
        } catch (Exception ioError) {
            final String message = "语音读取失败，可点击重试";
            boolean persisted = persistPendingRetry(file, targetEndpoint, maxDurationReached, message, enqueueGeneration);
            return () -> enterRetryState(file, targetEndpoint, maxDurationReached, message, persisted, enqueueGeneration);
        }
        try {
            boolean switched = !targetEndpoint.equals(settings.endpoint());
            store.enqueueMedia(targetEndpoint, "audio/mp4", bytes, "");
            deleteFileQuietly(file);
            clearPersistedPendingRetryIfMatches(file, enqueueGeneration);
            if (!switched) runtime.refresh();
            return () -> {
                if (!isAnyEnqueueInFlight()) enqueueInFlight = false;
                clearRetryStateIfMatches(file);
                if (destroyed) return;
                String msg = switched
                        ? "连接已切换，语音已存回原会话，不会发给新连接"
                        : (maxDurationReached ? "已达 60 秒上限并自动发送" : "语音已加入发送队列");
                Toast.makeText(appContext, msg, Toast.LENGTH_SHORT).show();
                dismiss();
            };
        } catch (Exception enqueueError) {
            final String message = "语音入队发送失败，可点击重试";
            boolean persisted = persistPendingRetry(file, targetEndpoint, maxDurationReached, message, enqueueGeneration);
            return () -> enterRetryState(file, targetEndpoint, maxDurationReached, message, persisted, enqueueGeneration);
        }
    }

    private void enterRetryState(File file, String targetEndpoint, boolean maxDurationReached,
                                 String message, boolean persisted, long enqueueGeneration) {
        if (!isAnyEnqueueInFlight()) {
            enqueueInFlight = false;
        }
        if (!persisted && file != null) {
            synchronized (PENDING_RETRY_LOCK) {
                String savedPath = pendingPrefs.getString(KEY_PENDING_FILE_PATH, "");
                boolean superseded = enqueueGeneration <= latestClearOrDiscardGeneration
                        || (!savedPath.trim().isEmpty() && !file.getAbsolutePath().equals(savedPath));
                if (superseded) {
                    restorePersistedPendingRetry();
                    if (!destroyed && panel != null) refreshIdleStatus();
                    return;
                }
            }
        }
        pendingRetryFile = file;
        pendingRetryEndpoint = targetEndpoint;
        pendingRetryMaxDuration = maxDurationReached;
        pendingRetryError = message;
        pendingRetryInMemoryFallback = !persisted;
        if (destroyed || panel == null) return;
        refreshIdleStatus();
        Toast.makeText(appContext, message, Toast.LENGTH_SHORT).show();
    }

    private void retryPendingEnqueue() {
        if (destroyed) return;
        if (isEnqueueBusy()) {
            refreshIdleStatus();
            return;
        }
        if (!hasValidPendingRetry()) {
            clearPersistedPendingRetry();
            clearRetryState();
            refreshIdleStatus();
            return;
        }
        enqueueRecordedFile(pendingRetryFile, pendingRetryEndpoint, pendingRetryMaxDuration, false);
    }

    private void discardPendingRetry() {
        if (destroyed) return;
        if (isEnqueueBusy()) {
            refreshIdleStatus();
            return;
        }
        File pending = pendingRetryFile;
        deleteFileQuietly(pending);
        clearPersistedPendingRetry();
        clearRetryState();
        transientStatusMessage = null;
        refreshIdleStatus();
        Toast.makeText(appContext, "已放弃未发送的语音", Toast.LENGTH_SHORT).show();
    }

    private boolean persistPendingRetry(File file, String targetEndpoint, boolean maxDurationReached,
                                        String message, long enqueueGeneration) {
        if (file == null || targetEndpoint == null || targetEndpoint.trim().isEmpty()) return false;
        String filePath = file.getAbsolutePath();
        synchronized (PENDING_RETRY_LOCK) {
            if (enqueueGeneration <= latestClearOrDiscardGeneration) {
                Log.w(LOG_TAG, "Skip stale pending retry persist after discard/clear: " + filePath);
                return false;
            }
            String savedPath = pendingPrefs.getString(KEY_PENDING_FILE_PATH, "");
            if (!savedPath.trim().isEmpty() && !filePath.equals(savedPath)
                    && (enqueueGeneration < currentPersistedGeneration || IN_FLIGHT_FILES.contains(savedPath))) {
                Log.w(LOG_TAG, "Skip overwriting newer/active pending retry (" + savedPath + ") with " + filePath);
                return false;
            }
            boolean committed = pendingPrefs.edit()
                    .putString(KEY_PENDING_FILE_PATH, filePath)
                    .putString(KEY_PENDING_ENDPOINT, targetEndpoint)
                    .putBoolean(KEY_PENDING_MAX_DURATION, maxDurationReached)
                    .putString(KEY_PENDING_ERROR, message != null ? message : "")
                    .commit();
            if (!committed) {
                Log.e(LOG_TAG, "SharedPreferences.Editor.commit() failed when persisting pending retry for " + filePath);
                if (settings != null && settings.diagnostics() != null) {
                    settings.diagnostics().record(
                            DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.MEDIA, DiagnosticLog.Result.FAIL);
                }
                return false;
            }
            currentPersistedGeneration = enqueueGeneration;
            return true;
        }
    }

    private void clearPersistedPendingRetry() {
        synchronized (PENDING_RETRY_LOCK) {
            if (!IN_FLIGHT_FILES.isEmpty()) {
                return;
            }
            latestClearOrDiscardGeneration = Math.max(latestClearOrDiscardGeneration, ++nextPendingGeneration);
            if (!pendingPrefs.getAll().isEmpty()) {
                boolean committed = pendingPrefs.edit().clear().commit();
                if (!committed) {
                    Log.e(LOG_TAG, "SharedPreferences.Editor.commit() failed when clearing pending pet voice retry");
                } else {
                    currentPersistedGeneration = 0L;
                }
            } else {
                currentPersistedGeneration = 0L;
            }
        }
    }

    private void clearPersistedPendingRetryIfMatches(File file, long enqueueGeneration) {
        if (file == null) return;
        String filePath = file.getAbsolutePath();
        synchronized (PENDING_RETRY_LOCK) {
            String savedPath = pendingPrefs.getString(KEY_PENDING_FILE_PATH, "");
            if (filePath.equals(savedPath) && enqueueGeneration >= currentPersistedGeneration) {
                boolean committed = pendingPrefs.edit().clear().commit();
                if (!committed) {
                    Log.e(LOG_TAG, "SharedPreferences.Editor.commit() failed when clearing matched pending retry: " + filePath);
                } else {
                    currentPersistedGeneration = 0L;
                }
            }
        }
    }

    private void restorePersistedPendingRetry() {
        if (recordingActive) return;
        synchronized (PENDING_RETRY_LOCK) {
            String path = pendingPrefs.getString(KEY_PENDING_FILE_PATH, "");
            String endpoint = pendingPrefs.getString(KEY_PENDING_ENDPOINT, "");
            boolean maxDuration = pendingPrefs.getBoolean(KEY_PENDING_MAX_DURATION, false);
            String error = pendingPrefs.getString(KEY_PENDING_ERROR, "");
            if (path.trim().isEmpty() || endpoint.trim().isEmpty()) {
                if (!pendingPrefs.getAll().isEmpty() && IN_FLIGHT_FILES.isEmpty()) {
                    if (!pendingPrefs.edit().clear().commit()) {
                        Log.e(LOG_TAG, "SharedPreferences.Editor.commit() failed when clearing incomplete pending retry");
                    } else {
                        currentPersistedGeneration = 0L;
                    }
                }
                if (!(pendingRetryInMemoryFallback && hasValidPendingRetry())) {
                    clearRetryState();
                }
                return;
            }
            File candidate = new File(path);
            if (IN_FLIGHT_FILES.contains(candidate.getAbsolutePath())) {
                pendingRetryFile = candidate;
                pendingRetryEndpoint = endpoint;
                pendingRetryMaxDuration = maxDuration;
                pendingRetryError = error.trim().isEmpty() ? "正在处理语音…" : error;
                pendingRetryInMemoryFallback = false;
                return;
            }
            if (!candidate.isFile()) {
                if (IN_FLIGHT_FILES.isEmpty()) {
                    if (!pendingPrefs.edit().clear().commit()) {
                        Log.e(LOG_TAG, "SharedPreferences.Editor.commit() failed when clearing missing pending file: " + path);
                    } else {
                        currentPersistedGeneration = 0L;
                    }
                }
                clearRetryState();
                return;
            }
            pendingRetryFile = candidate;
            pendingRetryEndpoint = endpoint;
            pendingRetryMaxDuration = maxDuration;
            pendingRetryError = error.trim().isEmpty() ? "发送失败，可点击重试或放弃" : error;
            pendingRetryInMemoryFallback = false;
        }
    }

    private static void deleteFileQuietly(File file) {
        if (file != null) {
            try { file.delete(); } catch (Exception ignored) { }
        }
    }

    private void clearRetryStateIfMatches(File file) {
        if (file == null || pendingRetryFile == null
                || file.getAbsolutePath().equals(pendingRetryFile.getAbsolutePath())) {
            clearRetryState();
        }
    }

    private void clearRetryState() {
        pendingRetryFile = null;
        pendingRetryEndpoint = null;
        pendingRetryError = null;
        pendingRetryMaxDuration = false;
        pendingRetryInMemoryFallback = false;
    }

    private boolean hasValidPendingRetry() {
        return pendingRetryFile != null && pendingRetryFile.isFile()
                && pendingRetryEndpoint != null && !pendingRetryEndpoint.trim().isEmpty();
    }

    private void refreshIdleStatus() {
        if (statusText == null || holdButton == null || holdBackground == null || palette == null) return;
        if (isEnqueueBusy()) {
            holdButton.setVisibility(View.VISIBLE);
            holdButton.setEnabled(false);
            holdButton.setText("正在处理语音…");
            holdBackground.setColor(palette.drawer);
            holdButton.setTextColor(palette.muted);
            if (retryRow != null) retryRow.setVisibility(View.GONE);
            statusText.setTextColor(palette.ink);
            statusText.setText("正在校验并入队发送…");
            return;
        }
        if (hasValidPendingRetry()) {
            holdButton.setVisibility(View.GONE);
            if (retryRow != null) {
                retryRow.setVisibility(View.VISIBLE);
                if (retryButton != null) retryButton.setEnabled(true);
                if (discardButton != null) discardButton.setEnabled(true);
            }
            statusText.setTextColor(palette.accent);
            statusText.setText(pendingRetryError != null ? pendingRetryError : "发送失败，点此重试或放弃");
            return;
        }
        if (retryRow != null) retryRow.setVisibility(View.GONE);
        holdButton.setVisibility(View.VISIBLE);
        boolean granted = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        holdButton.setEnabled(true);
        holdBackground.setColor(palette.accent);
        holdButton.setTextColor(palette.onAccent);
        holdButton.setText(granted ? "按住说话（松手即发）" : "点按授权麦克风后录发语音");
        if (transientStatusMessage != null) {
            statusText.setTextColor(micFgsElevatedIdle ? palette.accent : palette.ink);
            statusText.setText(transientStatusMessage);
        } else {
            statusText.setTextColor(palette.muted);
            statusText.setText(granted ? "直发原声 AAC · 最长 60 秒 · 上滑取消" : "尚未授予麦克风权限");
        }
    }

    private void updatePreparingLabel() {
        if (statusText == null || holdButton == null || holdBackground == null || palette == null) return;
        if (retryRow != null) retryRow.setVisibility(View.GONE);
        holdButton.setVisibility(View.VISIBLE);
        holdButton.setEnabled(true);
        if (cancelling) {
            holdBackground.setColor(palette.drawer);
            holdButton.setTextColor(palette.ink);
            holdButton.setText("松开取消");
            statusText.setTextColor(palette.ink);
            statusText.setText("松开手指将取消本次语音");
            return;
        }
        holdBackground.setColor(palette.accent);
        holdButton.setTextColor(palette.onAccent);
        holdButton.setText("正在准备录音…");
        statusText.setTextColor(palette.ink);
        statusText.setText("正在申请系统录音通道，请保持按住");
    }

    private void updateRecordingLabel() {
        if (statusText == null || holdButton == null || holdBackground == null || palette == null) return;
        if (retryRow != null) retryRow.setVisibility(View.GONE);
        holdButton.setVisibility(View.VISIBLE);
        holdButton.setEnabled(true);
        long elapsedMs = Math.max(0L, SystemClock.elapsedRealtime() - recordingStartedAt);
        long remainingSec = Math.max(0L, (MAX_DURATION_MS - elapsedMs + 999L) / 1000L);
        long elapsedSec = elapsedMs / 1000L;
        if (cancelling) {
            holdBackground.setColor(palette.drawer);
            holdButton.setTextColor(palette.ink);
            holdButton.setText("松开取消发送");
            statusText.setTextColor(palette.ink);
            statusText.setText("松开手指将取消本次语音");
            return;
        }
        holdBackground.setColor(palette.accent);
        holdButton.setTextColor(palette.onAccent);
        holdButton.setText("松开发送 · " + elapsedSec + "s");
        statusText.setTextColor(remainingSec <= 10 ? palette.accent : palette.ink);
        statusText.setText(remainingSec <= 10
                ? ("还剩 " + remainingSec + " 秒 · 上滑取消")
                : ("正在录音 " + elapsedSec + "s / 60s · 上滑取消"));
    }

    private int dp(int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
