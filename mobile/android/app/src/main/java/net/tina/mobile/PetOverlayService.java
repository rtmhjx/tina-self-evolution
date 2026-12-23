package net.tina.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsAnimation;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import org.json.JSONArray;
import org.json.JSONObject;
import java.time.Instant;

/** Explicitly started overlay; the WebView runs the selected Coo figure locally. */
public final class PetOverlayService extends Service {
    private static final String CHANNEL = "coo_pet_overlay_v1", STOP = "net.tina.mobile.STOP_PET";
    static final String VOICE_RESULT = "net.tina.mobile.PET_VOICE_RESULT", VOICE_TEXT = "voice_text";
    static final String VOICE_PERMISSION_RESULT = "net.tina.mobile.PET_VOICE_PERMISSION_RESULT", VOICE_PERMISSION_GRANTED = "granted";
    static final String VOICE_FGS_PREPARE = "net.tina.mobile.PET_VOICE_FGS_PREPARE";
    static final String VOICE_FGS_ABORT = "net.tina.mobile.PET_VOICE_FGS_ABORT";
    static final String EXTRA_PREPARE_SEQ = "prepare_seq", EXTRA_PREPARE_REASON = "prepare_reason";
    private static final int NOTIFICATION = 121;
    /** 当前是否有小人实例在显示；连接保存后据此决定是否重开（旧实例握着旧连接快照）。 */
    private static volatile boolean running;
    static boolean isRunning() { return running; }
    private static volatile String startupStatus = "未开启";
    private static volatile String appearanceStatus = "等待电脑外观";
    static String status() { return startupStatus + (running ? " · " + appearanceStatus : ""); }
    private boolean figureFallback;
    private boolean defaultFigureReady;
    static final String RETRY = "net.tina.mobile.RETRY_PET";
    static final String REFRESH_PREFS = "net.tina.mobile.REFRESH_PET_PREFS";
    private boolean figureReady;
    private int loadAttempt;
    private int startupError;
    private final PetRendererRecoveryPolicy rendererRecoveryPolicy = new PetRendererRecoveryPolicy();
    private Runnable rendererRecovery;
    private final Runnable startupWatchdog = new Runnable() { @Override public void run() {
        if (web == null || figureReady) return;
        if (server != null && server.resourceLoading()) {
            startupStatus = "正在下载角色资源（已接收 " + server.resourceBytes() / (1024 * 1024) + " MiB），请稍候";
            main.postDelayed(this, 5000); return;
        }
        if (loadAttempt == 0 && (startupError == 0 || startupError == 1)) {
            loadAttempt++;
            startupStatus = "资源加载较慢，正在重试一次";
            web.reload();
            main.postDelayed(this, 120_000);
        } else {
            if (startupError == 5) startupStatus = "角色脚本未能运行，请查看桌宠诊断";
            else if (startupError == 0 || startupError == 1) startupStatus = "角色未能显示，请重试或查看桌宠诊断";
            settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL,
                    DiagnosticLog.Metric.ERROR_CODE, startupError == 0 ? 6 : startupError, true);
        }
    }};
    private WindowManager manager;
    private WindowManager.LayoutParams hitPosition;
    private LinearLayout window;
    private View hitWindow;
    private final View[] uiWindows = new View[6];
    private final WindowManager.LayoutParams[] uiPositions = new WindowManager.LayoutParams[6];
    private final boolean[] uiAttached = new boolean[6];
    private WebView web;
    private WebView iconWeb;
    private PetChatWindow chatWindow;
    private PetVoicePanel voicePanel;
    private PetLocalServer server;
    private MobileRuntime runtime;
    private LocalStore store;
    private Settings settings;
    private PetAppearance appearance;
    private WorldAlertSettings alertRules;
    private long seenCursor;
    private String seenServer = "";
    private boolean touching;
    private boolean layoutDroppedWhileTouching;
    private long pressStarted;
    private float downX, downY;
    private boolean secondTap, moved;
    private PetTapGesture tapGesture = new PetTapGesture();
    private final KeyboardInsetsTracker keyboard = new KeyboardInsetsTracker();
    private boolean keyboardCheckScheduled;
    private int lastKeyboardGap = -1;
    private Boolean lastKeyboardVisible;
    private long keyboardRevision;
    private double viewportHeight;
    private final android.graphics.RectF iconBounds = new android.graphics.RectF();
    private String desiredLook = "", capturedLook = "";
    private String iconLook = "";
    private boolean iconFrameReady;
    private boolean iconCapturePending;
    private long iconAttempt;
    private long nextIconAttempt;
    private int iconFailures;
    private volatile boolean suspended;
    private boolean microphoneFgsActive;
    private android.content.BroadcastReceiver screenReceiver;
    private DisplayManager displayManager;
    private DisplayManager.DisplayListener displayListener;
    private final java.util.LinkedHashSet<String> seenReplies = new java.util.LinkedHashSet<>();
    private final AvatarCommandDispatcher avatarDispatcher = new AvatarCommandDispatcher();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable peekAfterQuiet = () -> {
        if (tapGesture.consumePeek(android.os.SystemClock.uptimeMillis(), new ScreenReadingSettings(this).peekOnDoubleTap())
                && window != null && manager != null) PeekConsentActivity.request(this);
    };
    private final Runnable keyboardCheck = () -> {
        keyboardCheckScheduled = false;
        if (Build.VERSION.SDK_INT < 30 || window == null) return;
        WindowInsets insets = window.getRootWindowInsets();
        if (insets != null && keyboard.recheck(insets.isVisible(WindowInsets.Type.ime()),
                insets.getInsets(WindowInsets.Type.ime()).bottom, android.os.SystemClock.uptimeMillis())) syncKeyboardFloor();
        if (keyboard.needsRecheck()) scheduleKeyboardCheck();
    };
    private final android.content.SharedPreferences.OnSharedPreferenceChangeListener appearanceListener = (prefs, key) -> main.post(this::applyAppearance);
    private final MobileRuntime.Observer observer = new MobileRuntime.Observer() {
        @Override public void onStatus(String text, boolean changed) { if (changed) { acceptNewEvents(); acceptNewReplies(); } }
        @Override public void onDemoHint() { showHint("提示预览", "左上角菜单 → 通知与提示，可以调整每个 World 的提醒方式。", "demo"); }
    };

    @Override public void onCreate() {
        super.onCreate(); runtime = MobileRuntime.get(this); store = LocalStore.get(this); settings = runtime.settings();
        settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.STARTED);
        appearance = new PetAppearance(this); alertRules = new WorldAlertSettings(this);
        appearance.prefs.registerOnSharedPreferenceChangeListener(appearanceListener);
        registerScreenReceiver();
        registerDisplayListener();
        NotificationManager notifications = (NotificationManager)getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "悬浮小人", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("保持你手动打开的桌宠和关闭入口"); notifications.createNotificationChannel(channel);
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            cancelRendererRecovery();
            startupStatus = "已关闭";
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!android.provider.Settings.canDrawOverlays(this) || settings.endpoint().isEmpty()) {
            cancelRendererRecovery();
            startupStatus = "尚未连接 Coo 或未允许悬浮窗";
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            Notification notification = notification();
            if (Build.VERSION.SDK_INT >= 34) {
                if (microphoneFgsActive) {
                    try {
                        startForeground(NOTIFICATION, notification,
                                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
                    } catch (RuntimeException lostEligibility) {
                        microphoneFgsActive = false;
                        startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
                    }
                } else {
                    startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
                }
            } else {
                startForeground(NOTIFICATION, notification);
            }
            boolean retry = intent != null && RETRY.equals(intent.getAction());
            if (retry) {
                rendererRecoveryPolicy.reset();
                cancelRendererRecovery();
            }
            if (window == null) showWindow();
            else if (web == null && rendererRecovery == null) {
                startupStatus = "正在重新加载角色";
                attachPetWebView();
            } else if (retry) {
                figureReady = false; startupError = 0; loadAttempt = 0;
                if (server != null) server.setFigureReady(false);
                startupStatus = "正在重新加载角色";
                main.removeCallbacks(startupWatchdog);
                web.reload();
                if (!suspended) main.postDelayed(startupWatchdog, 120_000);
            }
            if (intent != null && REFRESH_PREFS.equals(intent.getAction())) {
                if (server != null) server.refreshPrefsNow();
            }
            running = window != null;
            WoePerceptionReporter.onServiceStarted(this);
            if (intent != null && VOICE_PERMISSION_RESULT.equals(intent.getAction())) {
                boolean granted = intent.getBooleanExtra(VOICE_PERMISSION_GRANTED, false);
                if (voicePanel != null) voicePanel.onPermissionResult(granted);
                else if (granted && window != null) showVoicePanel();
            }
            if (intent != null && VOICE_FGS_PREPARE.equals(intent.getAction())) {
                int seq = intent.getIntExtra(EXTRA_PREPARE_SEQ, 0);
                boolean ok = window != null && !suspended && updateForegroundServiceType(true);
                String reason = ok ? null
                        : (window == null ? "悬浮窗未运行"
                        : suspended ? "屏幕已关闭，无法启动录音"
                        : checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED
                        ? "需要麦克风权限才能在悬浮窗直接录发语音"
                        : "系统禁止后台悬浮窗使用麦克风，请打开 CooDock 主界面按住输入框录音");
                PetVoiceActivity.completePrepare(seq, ok, reason);
                if (voicePanel != null) voicePanel.onMicrophoneFgsPrepared(seq, ok, reason);
            }
            if (intent != null && VOICE_FGS_ABORT.equals(intent.getAction())) {
                int seq = intent.getIntExtra(EXTRA_PREPARE_SEQ, 0);
                String reason = intent.getStringExtra(EXTRA_PREPARE_REASON);
                if (voicePanel != null) voicePanel.onMicrophoneFgsPrepared(seq, false, reason);
            }
            if (intent != null && VOICE_RESULT.equals(intent.getAction())) {
                String recognized = intent.getStringExtra(VOICE_TEXT);
                PetChatWindow editor = ensureChatWindow();
                if (editor != null && recognized != null && !recognized.trim().isEmpty()) {
                    boolean visible = editor.panel != null;
                    editor.appendRecognized(recognized);
                    if (!visible) android.widget.Toast.makeText(this, "语音已识别，点对话按钮查看草稿", android.widget.Toast.LENGTH_SHORT).show();
                }
            }
        } catch (Exception unavailable) {
            reportWindowCreationFailure();
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }
    private Notification notification() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, PetOverlayService.class).setAction(STOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_tina).setContentTitle("奶coo · 悬浮小人")
                .setContentText("小人加载与关闭状态可在 App 的桌宠页查看").setOngoing(true).setContentIntent(open)
                .setCategory(Notification.CATEGORY_SERVICE).setVisibility(Notification.VISIBILITY_PRIVATE)
                .addAction(new Notification.Action.Builder(null, "关闭小人", stop).build()).build();
    }
    @android.annotation.SuppressLint("SetJavaScriptEnabled")
    private WebView createPetWebView() {
        WebView created = new WebView(this);
        created.setBackgroundColor(Color.TRANSPARENT);
        created.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        if (Build.VERSION.SDK_INT >= 26) {
            created.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
        created.getSettings().setJavaScriptEnabled(true); created.getSettings().setDomStorageEnabled(false);
        created.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_DEFAULT);
        created.getSettings().setAllowFileAccess(false); created.getSettings().setAllowContentAccess(false);
        created.getSettings().setMediaPlaybackRequiresUserGesture(true);
        CookieManager.getInstance().setAcceptCookie(true);
        final String localPrefix = "http://127.0.0.1:";
        created.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (view != web) return;
                lastKeyboardVisible = null; viewportHeight = 0; keyboardRevision++;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                return !request.getUrl().toString().startsWith(localPrefix);
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (view != web) return;
                applyAppearance();
                if (suspended) {
                    view.evaluateJavascript("window.__cooSetSuspended?.(true)", null);
                    view.onPause();
                }
            }
            @Override public void onReceivedError(WebView view, android.webkit.WebResourceRequest request, android.webkit.WebResourceError error) {
                if (view == web) reportStartupProblem(1);
            }
            @Override public void onReceivedHttpError(WebView view, android.webkit.WebResourceRequest request, android.webkit.WebResourceResponse response) {
                if (view == web) reportStartupProblem(response.getStatusCode() == 413 ? 4 : response.getStatusCode() == 401 || response.getStatusCode() == 403 ? 2 : 3);
            }
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view != web) return true;
                startupError = 5;
                settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL,
                        DiagnosticLog.Metric.ERROR_CODE, startupError, true);
                destroyPetWebView();
                clearPetRendererState();
                long delayMs = rendererRecoveryPolicy.nextRecoveryDelayMs(SystemClock.elapsedRealtime());
                if (delayMs >= 0) {
                    startupStatus = "小人画面被系统回收，正在自动恢复";
                    scheduleRendererRecovery(delayMs);
                } else {
                    startupStatus = "小人渲染进程反复异常，已停止；请查看桌宠诊断";
                    stopSelf();
                }
                return true;
            }
        });
        created.setWebChromeClient(new android.webkit.WebChromeClient() {
            @Override public boolean onConsoleMessage(android.webkit.ConsoleMessage message) {
                if (created == web && message.messageLevel() == android.webkit.ConsoleMessage.MessageLevel.ERROR)
                    reportStartupProblem(message.message().contains("Failed to load resource") ? 1 : 5);
                return true;
            }
        });
        return created;
    }
    private void attachPetWebView() {
        startupError = 0;
        loadAttempt = 0;
        web = createPetWebView();
        window.addView(web, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.MATCH_PARENT));
        web.loadUrl(server.url());
        if (suspended) web.onPause();
        else main.postDelayed(startupWatchdog, 120_000);
        runtime.setPetVisible(!suspended);
    }
    private void destroyPetWebView() {
        WebView old = web;
        if (old == null) return;
        web = null;
        if (window != null) try { window.removeView(old); } catch (RuntimeException ignored) { }
        try { old.stopLoading(); } catch (RuntimeException ignored) { }
        old.destroy();
    }
    private void clearPetRendererState() {
        figureReady = false;
        touching = false; secondTap = false; layoutDroppedWhileTouching = false;
        tapGesture = new PetTapGesture();
        lastKeyboardVisible = null; viewportHeight = 0;
        main.removeCallbacks(startupWatchdog);
        main.removeCallbacks(peekAfterQuiet);
        if (hitWindow != null) hitWindow.setVisibility(View.GONE);
        detachAllUiWindows();
        if (server != null) server.setFigureReady(false);
        runtime.setPetVisible(false);
    }
    private void scheduleRendererRecovery(long delayMs) {
        rendererRecovery = () -> {
            rendererRecovery = null;
            if (window == null || server == null || web != null) return;
            try {
                attachPetWebView();
            } catch (RuntimeException unavailable) {
                destroyPetWebView();
                clearPetRendererState();
                reportWindowCreationFailure();
            }
        };
        main.postDelayed(rendererRecovery, delayMs);
    }
    private void cancelRendererRecovery() {
        if (rendererRecovery == null) return;
        main.removeCallbacks(rendererRecovery);
        rendererRecovery = null;
    }
    private void reportWindowCreationFailure() {
        startupError = 7;
        startupStatus = "小人窗口创建失败，请查看桌宠诊断";
        settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL,
                DiagnosticLog.Metric.ERROR_CODE, startupError, true);
    }
    private void showWindow() throws Exception {
        final String endpoint = settings.endpoint();
        server = new PetLocalServer(this, settings.connection(), kind -> { store.enqueuePetTouch(endpoint, kind); runtime.refresh(); }, this::acceptPetLayout, this::acceptAction, this::acceptLook, this::acceptIconLayout);
        avatarDispatcher.setRenderer(createBodyApi2Renderer(server));
        startupStatus = "正在获取角色资源";
        server.setFailureListener(this::reportStartupProblem);
        server.setFigureListener(this::acceptFigureStatus);
        manager = (WindowManager)getSystemService(WINDOW_SERVICE);
        window = new LinearLayout(this); window.setOrientation(LinearLayout.VERTICAL); window.setBackgroundColor(Color.TRANSPARENT);
        // A transparent full-screen drawing surface must not consume touches in other apps.
        WindowManager.LayoutParams position = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM |
                        WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT);
        position.gravity = Gravity.TOP | Gravity.START;
        position.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
        window.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) applyKeyboardInsets(insets, false);
            return insets;
        });
        if (Build.VERSION.SDK_INT >= 30) window.setWindowInsetsAnimationCallback(new WindowInsetsAnimation.Callback(
                WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
            @Override public void onPrepare(WindowInsetsAnimation animation) {
                if ((animation.getTypeMask() & WindowInsets.Type.ime()) != 0) {
                    keyboard.begin(android.os.SystemClock.uptimeMillis());
                    scheduleKeyboardCheck();
                }
            }
            @Override public WindowInsets onProgress(WindowInsets insets, java.util.List<WindowInsetsAnimation> running) {
                if (keyboard.isAnimating()) applyKeyboardInsets(insets, true);
                return insets;
            }
            @Override public void onEnd(WindowInsetsAnimation animation) {
                if ((animation.getTypeMask() & WindowInsets.Type.ime()) != 0) {
                    keyboard.end();
                    if (window != null) window.requestApplyInsets();
                    scheduleKeyboardCheck();
                }
            }
        });
        window.addOnLayoutChangeListener((view, l, t, r, b, oldL, oldT, oldR, oldB) -> syncKeyboardFloor());
        // Android 12+ allows touches through an untrusted overlay only below its opacity limit.
        position.alpha = Build.VERSION.SDK_INT >= 31 ? .79f : 1f;
        if (Build.VERSION.SDK_INT >= 28) position.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        manager.addView(window, position);
        hitWindow = newHitView(); hitWindow.setVisibility(View.GONE);
        hitPosition = hitParams(); manager.addView(hitWindow, hitPosition);
        for (int i = 0; i < uiWindows.length; i++) {
            uiWindows[i] = newHitView(); uiPositions[i] = hitParams(); uiWindows[i].setVisibility(View.GONE);
            uiAttached[i] = false;
        }
        seenCursor = store.latestCooCursor(settings.endpoint());
        seenServer = store.currentCooServer(settings.endpoint());
        for (LocalStore.Entry entry : store.messages(settings.endpoint(), 100)) if ("assistant".equals(entry.role)) seenReplies.add(entry.id);
        runtime.addObserver(observer);
        if (!isScreenInteractive()) applySuspended(true);
        attachPetWebView();
    }
    private void reportStartupProblem(int code) {
        main.post(() -> {
            if (web == null) return;
            settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL,
                    DiagnosticLog.Metric.ERROR_CODE, code, true);
            if (figureReady) {
                appearanceStatus = code == 2 ? "外观刷新认证失败" : code == 4 ? "新角色资源过大" : "外观刷新未完成，等待恢复";
                return;
            }
            startupError = code;
            startupStatus = code == 2 ? "桌宠资源认证失败，请检查连接" : code == 4 ? "角色资源超过当前通道大小限制" : code == 5 ? "角色脚本加载异常，请查看桌宠诊断" : "角色资源加载失败，正在等待重试";
        });
    }
    private void applyAppearance() {
        if (web == null || appearance == null) return;
        String script = "(function(){let s=document.documentElement.style;" +
                "s.setProperty('--phone-pet-alpha','" + (appearance.get(PetAppearance.PET) / 100f) + "');" +
                "s.setProperty('--phone-bubble-alpha','" + (appearance.get(PetAppearance.BUBBLE) / 100f) + "');" +
                "s.setProperty('--phone-controls-alpha','" + (appearance.get(PetAppearance.CONTROLS) / 100f) + "');})()";
        web.evaluateJavascript(script, null);
    }
    private void showHint(String source, String text, String id) {
        if (server == null) return;
        try {
            JSONArray beats = new JSONArray().put(new JSONObject().put("text", "【" + source + "】" + text).put("actions", new JSONArray()).put("anchors", new JSONArray()));
            server.send(new JSONObject().put("t", "say").put("id", id).put("beats", beats));
        } catch (Exception ignored) { }
    }
    @android.annotation.SuppressLint("ClickableViewAccessibility")
    private View newHitView() {
        View hit = new View(this); hit.setBackgroundColor(Color.TRANSPARENT);
        hit.setOnTouchListener((view, event) -> {
            if (web == null) return false;
            int action = event.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                touching = true; layoutDroppedWhileTouching = false;
                ScreenTouchService.noteTouch(); downX = event.getRawX(); downY = event.getRawY();
                pressStarted = android.os.SystemClock.uptimeMillis(); moved = false;
                float distance = Math.max(dp(36), android.view.ViewConfiguration.get(this).getScaledDoubleTapSlop());
                main.removeCallbacks(peekAfterQuiet);
                secondTap = tapGesture.down(view == hitWindow, new ScreenReadingSettings(this).peekOnDoubleTap(),
                        pressStarted, downX, downY, android.view.ViewConfiguration.getDoubleTapTimeout(), distance);
            }
            if (action == MotionEvent.ACTION_MOVE && Math.hypot(event.getRawX() - downX, event.getRawY() - downY) > dp(14)) moved = true;
            // Every press reaches the figure, including the second and subsequent pokes.
            int[] location = new int[2]; web.getLocationOnScreen(location);
            MotionEvent forwarded = MotionEvent.obtain(event);
            forwarded.setLocation(event.getRawX() - location[0], event.getRawY() - location[1]);
            web.dispatchTouchEvent(forwarded); forwarded.recycle();
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                long now = android.os.SystemClock.uptimeMillis();
                boolean tap = action == MotionEvent.ACTION_UP && !moved && now - pressStarted < 450;
                if (view == hitWindow && tap) {
                    // Touch has no desktop hover; explicitly reveal the two nearby actions.
                    web.evaluateJavascript("window.__cooPhoneShowTools?.()", null);
                }
                if (tapGesture.up(view == hitWindow, tap, secondTap, new ScreenReadingSettings(this).peekOnDoubleTap(),
                        now, event.getRawX(), event.getRawY())) main.postDelayed(peekAfterQuiet, PetTapGesture.PEEK_QUIET_MS);
                touching = false; secondTap = false;
                if (layoutDroppedWhileTouching) web.evaluateJavascript("window.__cooWakeLayout?.(true)", null);
                layoutDroppedWhileTouching = false;
            }
            return true;
        });
        return hit;
    }
    @android.annotation.SuppressLint("RtlHardcoded")
    private WindowManager.LayoutParams hitParams() {
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(1, 1, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM |
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT);
        // Hit regions use physical screen coordinates from the WebView.
        params.gravity = Gravity.TOP | Gravity.LEFT;
        if (Build.VERSION.SDK_INT >= 28) params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        return params;
    }
    private void acceptAction(String action) {
        main.post(() -> {
            if ("peek".equals(action)) { PeekConsentActivity.request(this); return; }
            if ("close".equals(action)) { stopSelf(); return; }
            if ("dress".equals(action)) { startActivity(new Intent(this, PetWardrobeActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return; }
            if ("prefs-error".equals(action)) { android.widget.Toast.makeText(this, "无法同步桌宠设置，请检查 Coo 连接", android.widget.Toast.LENGTH_SHORT).show(); return; }
            if ("chat".equals(action)) {
                if (voicePanel != null) voicePanel.dismiss();
                showChatInput(); return;
            }
            if ("voice".equals(action)) {
                if (chatWindow != null) chatWindow.dismiss(true);
                showVoicePanel(); return;
            }
            if (java.util.Arrays.asList("settings", "screen").contains(action)) {
                Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                open.putExtra("open_" + ("settings".equals(action) ? "pet" : action), true); startActivity(open);
            }
        });
    }
    private void showChatInput() {
        PetChatWindow editor = ensureChatWindow();
        if (editor != null) editor.show();
    }
    private PetChatWindow ensureChatWindow() {
        if (manager == null) return null;
        if (chatWindow == null) chatWindow = new PetChatWindow(this, manager, text -> {
            try {
                if (settings.endpoint().isEmpty()) throw new IllegalStateException("NO_CONNECTION");
                store.enqueue(settings.endpoint(), text); runtime.refresh(); return true;
            } catch (Exception failure) {
                android.widget.Toast.makeText(this, "消息没有保存，输入内容仍在这里", android.widget.Toast.LENGTH_SHORT).show();
                return false;
            }
        });
        return chatWindow;
    }
    private void showVoicePanel() {
        if (manager == null) return;
        if (voicePanel == null) {
            voicePanel = new PetVoicePanel(this, manager, settings, store, runtime, new PetVoicePanel.MicFgsController() {
                @Override public boolean setMicrophoneActive(boolean active) {
                    return updateForegroundServiceType(active);
                }
                @Override public boolean requestMicrophoneElevation(int prepareSeq) {
                    return PetVoiceActivity.prepareMicrophoneFgs(PetOverlayService.this, prepareSeq);
                }
            });
        }
        voicePanel.show();
    }
    private boolean hasMicrophoneForegroundType() {
        if (Build.VERSION.SDK_INT < 34) return true;
        return (getForegroundServiceType() & ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) != 0;
    }
    private boolean updateForegroundServiceType(boolean recordingVoice) {
        if (Build.VERSION.SDK_INT < 34) {
            if (!recordingVoice) {
                microphoneFgsActive = false;
                return true;
            }
            return checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }
        if (!recordingVoice) {
            if (!microphoneFgsActive && !hasMicrophoneForegroundType()) return true;
            try {
                startForeground(NOTIFICATION, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
                microphoneFgsActive = false;
                return true;
            } catch (RuntimeException error) {
                microphoneFgsActive = hasMicrophoneForegroundType();
                settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.STOP, DiagnosticLog.Result.FAIL);
                return false;
            }
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            microphoneFgsActive = false;
            return false;
        }
        if (microphoneFgsActive && hasMicrophoneForegroundType()) return true;
        int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        try {
            startForeground(NOTIFICATION, notification(), type);
            microphoneFgsActive = true;
            return true;
        } catch (RuntimeException error) {
            microphoneFgsActive = false;
            settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL);
            return false;
        }
    }
    private boolean isScreenInteractive() {
        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        return pm == null || pm.isInteractive();
    }
    private void registerScreenReceiver() {
        if (screenReceiver != null) return;
        screenReceiver = new android.content.BroadcastReceiver() {
            @Override public void onReceive(android.content.Context ctx, Intent intent) {
                String action = intent == null ? "" : intent.getAction();
                if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                    main.post(() -> { if (window != null) applySuspended(true); });
                } else if (Intent.ACTION_SCREEN_ON.equals(action)) {
                    main.post(() -> { if (window != null && isScreenInteractive()) applySuspended(false); });
                } else if (Intent.ACTION_USER_PRESENT.equals(action)) {
                    main.post(() -> {
                        if (window != null && isScreenInteractive()) {
                            applySuspended(false);
                            ensureVisibleAfterUnlock();
                        }
                    });
                }
            }
        };
        android.content.IntentFilter filter = new android.content.IntentFilter();
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_USER_PRESENT);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(screenReceiver, filter, android.content.Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(screenReceiver, filter);
        }
    }
    private void registerDisplayListener() {
        if (displayListener != null) return;
        displayManager = (DisplayManager) getSystemService(DISPLAY_SERVICE);
        if (displayManager == null) return;
        displayListener = new DisplayManager.DisplayListener() {
            @Override public void onDisplayAdded(int displayId) { }
            @Override public void onDisplayRemoved(int displayId) { }
            @Override public void onDisplayChanged(int displayId) {
                if (displayId != Display.DEFAULT_DISPLAY || window == null || displayManager == null) return;
                Display display = displayManager.getDisplay(displayId);
                if (display == null) return;
                int state = display.getState();
                if (state == Display.STATE_ON && isScreenInteractive()) {
                    applySuspended(false);
                } else if (state == Display.STATE_OFF) {
                    applySuspended(true);
                }
            }
        };
        displayManager.registerDisplayListener(displayListener, main);
    }
    private void ensureVisibleAfterUnlock() {
        if (suspended || window == null) return;
        if (window.getVisibility() != View.VISIBLE) window.setVisibility(View.VISIBLE);
        if (figureReady && hitWindow != null && hitWindow.getVisibility() != View.VISIBLE) hitWindow.setVisibility(View.VISIBLE);
        window.invalidate();
        if (web != null) {
            web.invalidate();
            web.evaluateJavascript("window.__cooWakeLayout?.(true)", null);
        }
    }
    private void applySuspended(boolean pause) {
        if (suspended == pause) return;
        suspended = pause;
        touching = false; secondTap = false; layoutDroppedWhileTouching = false;
        main.removeCallbacks(peekAfterQuiet);
        if (server != null) server.setSuspended(pause);
        runtime.setPetVisible(!pause && web != null);
        if (pause) {
            main.removeCallbacks(startupWatchdog);
            if (voicePanel != null) voicePanel.suspend();
            updateForegroundServiceType(false);
            if (chatWindow != null) chatWindow.dismiss(false);
            if (iconWeb != null) {
                iconWeb.evaluateJavascript("window.__cooSetSuspended?.(true)", null);
                iconWeb.onPause();
            }
            if (web != null) {
                web.evaluateJavascript("window.__cooSetSuspended?.(true)", null);
                web.onPause();
            }
            if (window != null) window.setVisibility(View.INVISIBLE);
            if (hitWindow != null) hitWindow.setVisibility(View.GONE);
            detachAllUiWindows();
            return;
        }
        if (web != null) {
            web.onResume();
            web.evaluateJavascript("window.__cooSetSuspended?.(false)", null);
            if (!figureReady) main.postDelayed(startupWatchdog, 120_000);
        }
        if (window != null) {
            window.setVisibility(View.VISIBLE);
            window.invalidate();
        }
        if (web != null) web.invalidate();
        if (figureReady && hitWindow != null) hitWindow.setVisibility(View.VISIBLE);
        if (iconWeb != null) {
            iconWeb.onResume();
            iconWeb.evaluateJavascript("window.__cooSetSuspended?.(false)", null);
        }
        scheduleIconCaptureIfNeeded();
    }
    private void acceptPetLayout(JSONObject layout) {
        if (suspended) return;
        final double x = layout.optDouble("x", Double.NaN), y = layout.optDouble("y", Double.NaN);
        final double w = layout.optDouble("w", Double.NaN), h = layout.optDouble("h", Double.NaN);
        final double vw = layout.optDouble("viewportW", Double.NaN), vh = layout.optDouble("viewportH", Double.NaN);
        if (!Double.isFinite(x) || !Double.isFinite(y) || !Double.isFinite(w) || !Double.isFinite(h) ||
                !Double.isFinite(vw) || !Double.isFinite(vh) || vw <= 0 || vh <= 0 || w <= 0 || h <= 0) return;
        main.post(() -> {
            if (suspended || web == null || hitWindow == null || web.getWidth() <= 0 || web.getHeight() <= 0) return;
            if (touching) {
                layoutDroppedWhileTouching = true;
                return;
            }
            viewportHeight = vh;
            syncKeyboardFloor();
            double sx = web.getWidth() / vw, sy = web.getHeight() / vh;
            int pad = dp(6), left = Math.max(0, (int)Math.floor(x * sx) - pad), top = Math.max(0, (int)Math.floor(y * sy) - pad);
            int right = Math.min(web.getWidth(), (int)Math.ceil((x + w) * sx) + pad), bottom = Math.min(web.getHeight(), (int)Math.ceil((y + h) * sy) + pad);
            if (right <= left || bottom <= top) return;
            if (!figureReady) {
                figureReady = true;
                if (server != null) server.setFigureReady(true);
                startupStatus = "角色画面已就绪"; main.removeCallbacks(startupWatchdog);
                settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.START, DiagnosticLog.Result.OK);
            }
            int[] location = new int[2]; web.getLocationOnScreen(location);
            updateHit(hitWindow, hitPosition, left + location[0], top + location[1], right - left, bottom - top);
            if (hitWindow.getVisibility() != View.VISIBLE) hitWindow.setVisibility(View.VISIBLE);
            JSONArray regions = layout.optJSONArray("ui");
            for (int i = 0; i < uiWindows.length; i++) {
                JSONObject rect = regions == null ? null : regions.optJSONObject(i);
                if (rect == null) { detachUiWindow(i); continue; }
                double rx = rect.optDouble("x", Double.NaN), ry = rect.optDouble("y", Double.NaN), rw = rect.optDouble("w", Double.NaN), rh = rect.optDouble("h", Double.NaN);
                if (!Double.isFinite(rx) || !Double.isFinite(ry) || !Double.isFinite(rw) || !Double.isFinite(rh) || rw <= 0 || rh <= 0) { detachUiWindow(i); continue; }
                // A visible phone control can move between drawing and window dispatch.
                int uiPad = "tools".equals(rect.optString("kind")) ? dp(12) : 0;
                int l = Math.max(0, (int)Math.floor(rx * sx) - uiPad), t = Math.max(0, (int)Math.floor(ry * sy) - uiPad);
                int r = Math.min(web.getWidth(), (int)Math.ceil((rx + rw) * sx) + uiPad), b = Math.min(web.getHeight(), (int)Math.ceil((ry + rh) * sy) + uiPad);
                if (r <= l || b <= t) { detachUiWindow(i); continue; }
                attachOrUpdateUiWindow(i, l + location[0], t + location[1], r - l, b - t);
            }
        });
    }
    /** The desktop's existing 15-second look snapshot is the change signal, not a screenshot loop. */
    private void acceptLook(JSONObject skin) {
        final String look = skin.toString();
        main.post(() -> {
            if (!look.equals(desiredLook)) {
                figureFallback = false; defaultFigureReady = false;
                iconFailures = 0; nextIconAttempt = 0;
            }
            appearanceStatus = figureFallback ? defaultFigureReady ? "正在使用默认形象，电脑目标角色未能加载"
                    : "电脑目标角色未能加载，正在尝试默认形象" : "已读取电脑最新外观";
            desiredLook = look;
            scheduleIconCaptureIfNeeded();
        });
    }
    private void scheduleIconCaptureIfNeeded() {
        if (suspended || web == null || desiredLook.isEmpty() || desiredLook.equals(capturedLook)
                || iconCapturePending || android.os.SystemClock.elapsedRealtime() < nextIconAttempt) return;
        iconCapturePending = true;
        // Allow the renderer to receive and apply the same snapshot first.
        main.postDelayed(this::capturePetIcon, 1800);
    }
    private void acceptFigureStatus(JSONObject event) {
        main.post(() -> {
            if (web == null) return;
            boolean ok = event.optBoolean("ok"), target = event.optBoolean("target_match");
            boolean isDefault = event.optBoolean("default_figure");
            settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.FIGURE,
                    ok ? DiagnosticLog.Result.OK : DiagnosticLog.Result.FAIL,
                    DiagnosticLog.Metric.TARGET_MATCH, target ? 1 : 0, true);
            if (!ok) {
                DiagnosticLog.FigureFailure reason = DiagnosticLog.FigureFailure.fromCode(event.optInt("reason_kind"));
                settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.FIGURE, DiagnosticLog.Result.FAIL,
                        DiagnosticLog.Metric.FIGURE_REASON, reason.code, true);
                if (target) {
                    figureFallback = !isDefault; defaultFigureReady = false;
                    appearanceStatus = isDefault ? "默认形象未能显示，请查看桌宠诊断"
                            : "电脑目标角色未能加载，正在尝试默认形象";
                    settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.PET, DiagnosticLog.Result.FAIL,
                            DiagnosticLog.Metric.ERROR_CODE, 8, true);
                } else if (figureFallback && isDefault) {
                    defaultFigureReady = false;
                    appearanceStatus = "电脑目标与默认形象均未能加载，请查看桌宠诊断";
                }
            } else if (target) {
                figureFallback = false; defaultFigureReady = false; appearanceStatus = "电脑角色与装扮已应用";
            } else if (figureFallback && isDefault) {
                defaultFigureReady = true; appearanceStatus = "正在使用默认形象，电脑目标角色未能加载";
            }
        });
    }
    private void acceptIconLayout(JSONObject layout) {
        if ("phone-icon-image".equals(layout.optString("t"))) {
            String look = layout.optString("look", ""), data = layout.optString("data", "");
            if (data.isEmpty() || data.length() > 400000) return;
            main.post(() -> {
                if (!iconCapturePending || !look.equals(iconLook) || !look.equals(desiredLook)) return;
                try {
                    byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                    android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bitmap != null) {
                        if (PetHeadIcon.publish(this, settings.endpoint(), bitmap)) { capturedLook = look; iconFailures = 0; }
                        bitmap.recycle();
                    }
                } catch (RuntimeException ignored) { }
                closeIconRenderer();
            });
            return;
        }
        final double x = layout.optDouble("x", Double.NaN), y = layout.optDouble("y", Double.NaN);
        final double w = layout.optDouble("w", Double.NaN), h = layout.optDouble("h", Double.NaN);
        final double vw = layout.optDouble("viewportW", Double.NaN), vh = layout.optDouble("viewportH", Double.NaN);
        if (!Double.isFinite(x) || !Double.isFinite(y) || !Double.isFinite(w) || !Double.isFinite(h) ||
                !Double.isFinite(vw) || !Double.isFinite(vh) || vw <= 0 || vh <= 0 || w <= 0 || h <= 0) return;
        main.post(() -> {
            if (iconWeb == null || iconWeb.getWidth() <= 0 || iconWeb.getHeight() <= 0) return;
            double sx = iconWeb.getWidth() / vw, sy = iconWeb.getHeight() / vh;
            iconBounds.set((float)(x * sx), (float)(y * sy), (float)((x + w) * sx), (float)((y + h) * sy));
            if (!iconFrameReady) {
                iconFrameReady = true;
                final WebView source = iconWeb; final String look = iconLook;
                main.postDelayed(() -> finishPetIcon(source, look), 700);
            }
        });
    }
    @android.annotation.SuppressLint("SetJavaScriptEnabled")
    private void capturePetIcon() {
        if (web == null || server == null || manager == null) { iconCapturePending = false; return; }
        final String look = desiredLook;
        final long attempt = ++iconAttempt;
        final PetLocalServer sourceServer = server;
        iconLook = look;
        // The official whale pack supplies portrait previews for its colour and outfit.
        // Fetch them off the UI thread; this also supports other packs with preview metadata.
        new Thread(() -> {
            android.graphics.Bitmap portrait = null;
            try {
                byte[] data = sourceServer.figureThumbnail(new JSONObject(look));
                if (data != null) portrait = android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length);
            } catch (Exception ignored) { }
            final android.graphics.Bitmap result = portrait;
            main.post(() -> {
                if (!iconCapturePending || attempt != iconAttempt || sourceServer != server || !look.equals(desiredLook)) {
                    if (result != null) result.recycle();
                    if (iconCapturePending && attempt == iconAttempt && sourceServer == server) closeIconRenderer();
                    return;
                }
                boolean published = result != null && PetHeadIcon.publish(this, settings.endpoint(), result);
                if (result != null) result.recycle();
                if (published) { capturedLook = look; iconFailures = 0; closeIconRenderer(); }
                else {
                    try {
                        if ("coo".equals(new JSONObject(look).optString("figure", "coo"))) {
                            final WebView target = web;
                            target.evaluateJavascript("window.__cooPhoneIcon&&window.__cooPhoneIcon(" + look + ")", accepted -> {
                                if (attempt == iconAttempt && iconCapturePending && !"true".equals(accepted)) captureRenderedIcon(look);
                            });
                            main.postDelayed(() -> { if (attempt == iconAttempt && iconCapturePending) closeIconRenderer(); }, 12000);
                        } else captureRenderedIcon(look);
                    } catch (Exception error) { captureRenderedIcon(look); }
                }
            });
        }, "coo-pet-icon").start();
    }
    @android.annotation.SuppressLint({"SetJavaScriptEnabled", "RtlHardcoded"})
    private void captureRenderedIcon(String look) {
        if (web == null || server == null || manager == null || !look.equals(desiredLook)) { closeIconRenderer(); return; }
        try {
            // A separate, invisible and non-interactive renderer never alters the visible pet.
            iconBounds.setEmpty(); iconFrameReady = false; iconLook = look;
            final WebView source = new WebView(this); iconWeb = source;
            source.setBackgroundColor(Color.TRANSPARENT);
            source.getSettings().setJavaScriptEnabled(true);
            source.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_DEFAULT);
            source.getSettings().setAllowFileAccess(false); source.getSettings().setAllowContentAccess(false);
            source.getSettings().setMediaPlaybackRequiresUserGesture(true);
            WindowManager.LayoutParams params = new WindowManager.LayoutParams(dp(256), dp(256), WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE, PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.LEFT; params.alpha = 0f;
            source.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                    return !request.getUrl().toString().startsWith("http://127.0.0.1:");
                }
                @Override public void onPageFinished(WebView view, String url) {
                    if (view != iconWeb) return;
                    view.evaluateJavascript("(()=>{let s=document.createElement('style');s.textContent='body *{visibility:hidden!important} #figureLayer,#figureLayer *{visibility:visible!important}';document.head.appendChild(s)})()", null);
                    if (suspended) {
                        view.evaluateJavascript("window.__cooSetSuspended?.(true)", null);
                        view.onPause();
                    }
                }
                @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                    main.post(() -> { if (view == iconWeb) closeIconRenderer(); });
                    return true;
                }
            });
            manager.addView(source, params);
            source.loadUrl(server.iconUrl());
            // Figure packs themselves may take up to 20 seconds to become ready.
            main.postDelayed(() -> { if (iconWeb == source) finishPetIcon(source, look); }, 30000);
        } catch (RuntimeException unavailable) { closeIconRenderer(); }
    }
    private void finishPetIcon(WebView source, String look) {
        if (iconWeb != source) return;
        try {
            if (web != null && look.equals(desiredLook) && iconBounds.width() > 0 && iconBounds.height() > 0) {
                    android.graphics.Bitmap bitmap = android.graphics.Bitmap.createBitmap(192, 192, android.graphics.Bitmap.Config.ARGB_8888);
                    android.graphics.Canvas canvas = new android.graphics.Canvas(bitmap);
                    float scale = 160f / Math.max(iconBounds.width(), iconBounds.height());
                    canvas.translate(96f, 96f); canvas.scale(scale, scale);
                    canvas.translate(-iconBounds.centerX(), -iconBounds.centerY());
                    source.draw(canvas);
                    int[] pixels = new int[192 * 192]; bitmap.getPixels(pixels, 0, 192, 0, 0, 192, 192);
                    int visible = 0; for (int pixel : pixels) if ((pixel >>> 24) > 16) visible++;
                    if (visible > 30 && PetHeadIcon.publish(this, settings.endpoint(), bitmap)) { capturedLook = look; iconFailures = 0; }
                    bitmap.recycle();
            }
        } catch (RuntimeException | OutOfMemoryError ignoredError) { /* Keep the last good icon. */ }
        finally { closeIconRenderer(); }
    }
    private void closeIconRenderer() {
        if (iconWeb != null) {
            WebView old = iconWeb; iconWeb = null;
            try { manager.removeViewImmediate(old); } catch (RuntimeException ignored) { }
            try { old.stopLoading(); } catch (RuntimeException ignored) { }
            old.destroy();
        }
        if (!desiredLook.equals(capturedLook)) {
            iconFailures = Math.min(6, iconFailures + 1);
            long delay = Math.min(900_000L, 15_000L << Math.max(0, iconFailures - 1));
            nextIconAttempt = android.os.SystemClock.elapsedRealtime() + delay;
        } else {
            iconFailures = 0;
        }
        iconCapturePending = false;
    }
    private void attachOrUpdateUiWindow(int index, int x, int y, int width, int height) {
        if (manager == null || uiWindows[index] == null) return;
        WindowManager.LayoutParams params = uiPositions[index];
        if (!uiAttached[index]) {
            params.x = x; params.y = y; params.width = width; params.height = height;
            uiWindows[index].setVisibility(View.VISIBLE);
            try {
                manager.addView(uiWindows[index], params);
                uiAttached[index] = true;
            } catch (RuntimeException ignored) { }
            return;
        }
        if (uiWindows[index].getVisibility() != View.VISIBLE) uiWindows[index].setVisibility(View.VISIBLE);
        updateHit(uiWindows[index], params, x, y, width, height);
    }
    private void detachUiWindow(int index) {
        View ui = uiWindows[index];
        if (ui == null) return;
        ui.setVisibility(View.GONE);
        if (uiAttached[index] && manager != null) {
            try { manager.removeView(ui); } catch (RuntimeException ignored) { }
        }
        uiAttached[index] = false;
    }
    private void detachAllUiWindows() {
        for (int i = 0; i < uiWindows.length; i++) detachUiWindow(i);
    }
    private void updateHit(View view, WindowManager.LayoutParams params, int x, int y, int width, int height) {
        if (params.x == x && params.y == y && params.width == width && params.height == height) return;
        params.x = x; params.y = y; params.width = width; params.height = height;
        try { manager.updateViewLayout(view, params); } catch (RuntimeException ignored) { }
    }
    @android.annotation.TargetApi(30)
    private void applyKeyboardInsets(WindowInsets insets, boolean duringAnimation) {
        int inset = insets.getInsets(WindowInsets.Type.ime()).bottom;
        boolean changed = duringAnimation ? keyboard.progress(inset, android.os.SystemClock.uptimeMillis())
                : keyboard.apply(insets.isVisible(WindowInsets.Type.ime()), inset);
        if (changed) syncKeyboardFloor();
        if (keyboard.needsRecheck()) scheduleKeyboardCheck();
    }
    private void scheduleKeyboardCheck() {
        if (keyboardCheckScheduled) return;
        keyboardCheckScheduled = true;
        main.postDelayed(keyboardCheck, 350);
    }
    private void syncKeyboardFloor() {
        if (Build.VERSION.SDK_INT < 30 || server == null || web == null || web.getHeight() <= 0 || viewportHeight <= 0) return;
        int gap = 0;
        if (keyboard.visible()) {
            int[] location = new int[2]; web.getLocationOnScreen(location);
            int keyboardTop = manager.getMaximumWindowMetrics().getBounds().bottom - keyboard.inset();
            int covered = Math.max(0, location[1] + web.getHeight() - keyboardTop);
            gap = (int)Math.round(covered * viewportHeight / web.getHeight());
        }
        if (lastKeyboardVisible != null && lastKeyboardVisible == keyboard.visible() && lastKeyboardGap == gap) return;
        // Keyboard geometry is local to this WebView. Deliver it directly instead of
        // relying on a reconnecting event socket that may lose the current floor.
        final WebView target = web;
        final long revision = ++keyboardRevision;
        lastKeyboardVisible = keyboard.visible(); lastKeyboardGap = gap;
        String script = "(function(){if(typeof window.__cooMobileKeyboard!=='function')return false;" +
                "window.__cooMobileKeyboard(" + keyboard.visible() + "," + gap + ");return true;})()";
        target.evaluateJavascript(script, applied -> {
            if (target != web || revision != keyboardRevision) return;
            if (!"true".equals(applied)) lastKeyboardVisible = null; // retry after the page is ready
        });
        android.util.Log.d("NaiCooPet", "keyboard=" + keyboard.visible() + " inset=" + keyboard.inset() + " gap=" + gap);
    }
    private AvatarCommandDispatcher.AvatarRenderer createBodyApi2Renderer(final PetLocalServer petServer) {
        return new AvatarCommandDispatcher.AvatarRenderer() {
            @Override public AvatarCommandDispatcher.RendererKind kind() {
                return AvatarCommandDispatcher.RendererKind.BODY_API_2;
            }
            @Override public void interrupt() {
                try { petServer.send(new JSONObject().put("t", "phone-interrupt")); } catch (Exception ignored) { }
            }
            @Override public void perform(java.util.List<String> actions, int holdMs, boolean interrupt, AvatarCommandDispatcher.AvatarCue cue) {
                try {
                    JSONObject message = new JSONObject().put("t", "act").put("actions", new JSONArray(actions));
                    if (holdMs > 0) message.put("hold_ms", holdMs);
                    if (interrupt) message.put("interrupt", true);
                    JSONObject cueJson = PetEventActions.toCueJson(cue);
                    if (cueJson != null) message.put("avatar_cue", cueJson);
                    petServer.send(message);
                } catch (Exception ignored) { }
            }
            @Override public void say(String id, String text, java.util.List<String> actions, AvatarCommandDispatcher.AvatarCue cue) {
                try {
                    JSONObject beat = new JSONObject()
                            .put("text", text)
                            .put("actions", new JSONArray(actions))
                            .put("anchors", new JSONArray());
                    JSONObject cueJson = PetEventActions.toCueJson(cue);
                    if (cueJson != null) beat.put("avatar_cue", cueJson);
                    JSONArray beats = new JSONArray().put(beat);
                    JSONObject payload = new JSONObject().put("t", "say").put("beats", beats);
                    if (id != null && !id.isEmpty()) payload.put("id", id);
                    petServer.send(payload);
                } catch (Exception ignored) { }
            }
        };
    }
    private static void sanitizePhoneStateCommand(JSONObject command) throws Exception {
        // Desktop settings never move the phone pet or open the phone microphone.
        command.remove("startX"); command.remove("startY"); command.remove("rememberPosition");
        command.put("mic", false); command.put("doubleClickChat", false);
        if ("prefs".equals(command.optString("t")))
            command.put("hoverButtons", new JSONArray().put("chat").put("voice"));
    }
    private void acceptNewReplies() {
        if (server == null) return;
        for (LocalStore.Entry entry : store.messages(settings.endpoint(), 100)) {
            if (!"assistant".equals(entry.role) || !seenReplies.add(entry.id)) continue;
            try {
                long age = System.currentTimeMillis() - Instant.parse(entry.createdAt).toEpochMilli();
                if (age > 60_000 || age < -60_000) continue;
                avatarDispatcher.dispatch(PetEventActions.fromReply(entry));
            } catch (Exception ignored) { }
        }
        while (seenReplies.size() > 500) seenReplies.remove(seenReplies.iterator().next());
    }
    private void acceptNewEvents() {
        if (server == null) return;
        String currentServer = store.currentCooServer(settings.endpoint());
        if (!currentServer.equals(seenServer)) { seenServer = currentServer; seenCursor = 0; }
        for (JSONObject event : store.cooEvents(settings.endpoint(), seenCursor, 200, false)) {
            long cursor = event.optLong("cursor", 0); seenCursor = Math.max(seenCursor, cursor);
            try {
                long age = System.currentTimeMillis() - Instant.parse(event.getString("ts")).toEpochMilli();
                if (age > 60_000 || age < -60_000) continue; // catch-up is recorded, not replayed as live speech
                String eventType = event.optString("type");
                if ("pet.command".equals(eventType)) {
                    AvatarCommandDispatcher.AvatarCommand petCommand = PetEventActions.fromPetCommand(event, settings.deviceId());
                    if (petCommand != null) {
                        avatarDispatcher.dispatch(petCommand);
                        continue;
                    }
                    JSONObject command = event.optJSONObject("command");
                    if (command == null) continue;
                    String t = command.optString("t");
                    if ("say".equals(t)) {
                        boolean showSay = alertRules.get("desktop-pet", WorldAlertSettings.ENABLED) && alertRules.get("desktop-pet", WorldAlertSettings.BUBBLE);
                        JSONArray raw = command.optJSONArray("beats"), beats = new JSONArray();
                        if (raw != null) for (int i = 0; i < raw.length(); i++) {
                            JSONObject beat = raw.optJSONObject(i); if (beat == null) continue;
                            JSONArray rawActions = beat.optJSONArray("actions"), actions = new JSONArray();
                            if (rawActions != null) for (int j = 0; j < rawActions.length(); j++) {
                                String word = rawActions.optString(j, "");
                                if ("interrupt-animation".equals(word)) {
                                    avatarDispatcher.dispatch(AvatarCommandDispatcher.AvatarCommand.interrupt(null));
                                } else {
                                    String clean = AvatarCommandDispatcher.sanitizeActionToken(word);
                                    if (clean != null) actions.put(clean);
                                }
                            }
                            if (showSay) beats.put(new JSONObject().put("text", beat.optString("text")).put("actions", actions).put("anchors", new JSONArray()));
                        }
                        if (showSay && beats.length() > 0) {
                            String sayId = command.optString("id", "");
                            server.send(new JSONObject().put("t", "say").put("id", sayId.isEmpty() ? ("coo-event-" + cursor) : sayId).put("beats", beats));
                        }
                    } else if (java.util.Arrays.asList("status", "listen", "prefs").contains(t)) {
                        sanitizePhoneStateCommand(command);
                        server.send(command);
                    }
                    continue;
                }
                JSONObject meta = event.optJSONObject("meta");
                String source = event.optString("source"), kind = meta == null ? "" : meta.optString("kind");
                WorldHint hint = WorldHint.from(event, alertRules.get(source, WorldAlertSettings.ALL_EVENTS));
                boolean show = hint != null && alertRules.get(hint.source, WorldAlertSettings.ENABLED) && alertRules.get(hint.source, WorldAlertSettings.BUBBLE);
                if (CooMobileSource.matches(source) && "coo_mobile.pet_control".equals(eventType) && meta != null) {
                    // A real Cortico tool event, addressed to this device. No chat or tool result is invented.
                    avatarDispatcher.dispatch(PetEventActions.fromMobilePetControl(event, settings.deviceId()));
                } else if (CooMobileSource.matches(source) && "coo_mobile.pet_state".equals(eventType) && meta != null) {
                    AvatarCommandDispatcher.AvatarCommand stateAct = PetEventActions.fromPetStateAct(event, settings.deviceId());
                    if (stateAct != null) {
                        avatarDispatcher.dispatch(stateAct);
                    } else {
                        JSONObject command = meta.optJSONObject("command");
                        if (command != null && java.util.Arrays.asList("status", "listen", "prefs").contains(command.optString("t"))) {
                            sanitizePhoneStateCommand(command);
                            server.send(command);
                        }
                    }
                } else if ("desktop-pet".equals(source) && "say".equals(kind)) {
                    JSONArray raw = meta.optJSONArray("beats"), beats = new JSONArray();
                    if (raw != null) for (int i=0; i<raw.length(); i++) {
                        JSONObject beat = raw.optJSONObject(i); if (beat != null) {
                            JSONObject mood = beat.optJSONObject("mood"); JSONArray actions = new JSONArray();
                            String word = mood == null ? "" : mood.optString("id");
                            if (PetEventActions.explicitInterrupt(source, kind, word))
                                avatarDispatcher.dispatch(AvatarCommandDispatcher.AvatarCommand.interrupt(null));
                            else if (!word.isEmpty()) actions.put(word);
                            if (show) beats.put(new JSONObject().put("text", beat.optString("text")).put("actions", actions).put("anchors", new JSONArray()));
                        }
                    }
                    if (show && beats.length() > 0) server.send(new JSONObject().put("t", "say").put("id", "coo-event-" + cursor).put("beats", beats));
                } else if (show) {
                    // Show the actual source explicitly; it is not a new message from the model.
                    showHint(source, hint.text, "coo-hint-" + cursor);
                }
            } catch (Exception ignored) { /* Bad individual event does not break the stored feed. */ }
        }
    }
    @Override public void onDestroy() {
        WoePerceptionReporter.onServiceStopped(this);
        cancelRendererRecovery();
        avatarDispatcher.setRenderer(null);
        running = false;
        if (figureReady || startupError == 0) startupStatus = "已关闭";
        if (screenReceiver != null) {
            try { unregisterReceiver(screenReceiver); } catch (RuntimeException ignored) {}
            screenReceiver = null;
        }
        if (displayManager != null && displayListener != null) {
            try { displayManager.unregisterDisplayListener(displayListener); } catch (RuntimeException ignored) {}
        }
        displayListener = null;
        displayManager = null;
        if (voicePanel != null) { voicePanel.destroy(); voicePanel = null; }
        updateForegroundServiceType(false);
        if (chatWindow != null) chatWindow.dismiss(true);
        closeIconRenderer();
        settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.STOP, DiagnosticLog.Result.STOPPED);
        if (appearance != null) appearance.prefs.unregisterOnSharedPreferenceChangeListener(appearanceListener);
        runtime.setPetVisible(false); runtime.removeObserver(observer); main.removeCallbacksAndMessages(null);
        if (manager != null && hitWindow != null) try { manager.removeView(hitWindow); } catch (RuntimeException ignored) {}
        detachAllUiWindows();
        if (web != null) web.onPause();
        destroyPetWebView();
        if (manager != null && window != null) try { manager.removeView(window); } catch (RuntimeException ignored) {}
        if (server != null) { server.close(); server = null; }
        hitWindow = null; window = null; stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
