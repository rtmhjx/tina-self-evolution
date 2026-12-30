package net.tina.mobile;

import android.app.Activity;
import androidx.activity.ComponentActivity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Build;
import android.content.pm.PackageManager;
import android.Manifest;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.NumberPicker;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.Spinner;
import android.widget.ArrayAdapter;
import android.widget.AdapterView;
import org.json.JSONObject;
import org.json.JSONArray;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import android.media.MediaRecorder;
import android.media.MediaPlayer;
import android.graphics.BitmapFactory;
import android.widget.ImageView;
import java.io.File;
import java.nio.file.Files;

public final class MainActivity extends ComponentActivity {
    private static boolean activityStartedInProcess;
    private int BG, PANEL, INK, MUTED, GREEN, GOLD, DRAWER, ON_GREEN, SELECTED, DIVIDER, USER_MESSAGE, MEDIA_SURFACE;
    private Settings settings;
    private LocalStore store;
    private MobileRuntime runtime;
    private TextView backgroundHint;
    private TextView screenHint;
    private TextView petHint;
    private final Runnable petStatusUpdate = new Runnable() {
        @Override public void run() {
            if (petHint == null || !resumed || !"pet".equals(tab)) return;
            petHint.setText("桌宠状态：" + PetOverlayService.status());
            uiHandler.postDelayed(this, 1200);
        }
    };
    private TextView desktopScreenHint;
    private TextView cameraHint, cameraQualityHint, cameraIntervalHint;
    private ImageView cameraPreview;
    private SeekBar cameraInterval;
    private Switch cameraAdaptive, cameraProactive;
    private boolean updatingCameraUi;
    private final android.os.Handler uiHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable screenStatusUpdate = new Runnable() {
        @Override public void run() {
            if (screenHint == null || !resumed) return;
            screenHint.setText("手机读屏：" + ScreenCaptureService.status());
            uiHandler.postDelayed(this, 1200);
        }
    };
    private final Runnable cameraStatusUpdate = new Runnable() {
        @Override public void run() {
            if (!resumed || cameraHint == null || !"camera".equals(tab)) return;
            CameraSettings config = new CameraSettings(MainActivity.this);
            cameraHint.setText((CameraCaptureService.active() ? "正在观察 · " : "未开启 · ") + CameraCaptureService.status()
                    + "\n当前镜头：" + (config.facing().equals("front") ? "前摄" : "后摄"));
            Bitmap image = CameraCaptureService.preview();
            cameraPreview.setImageBitmap(image);
            cameraQualityHint.setText("清晰度上限：" + cameraQualityName(config.quality()));
            if (!cameraInterval.isPressed()) { cameraInterval.setProgress(config.seconds() - 2); cameraIntervalHint.setText("基础间隔：" + config.seconds() + " 秒"); }
            updatingCameraUi = true;
            cameraAdaptive.setChecked(config.adaptive()); cameraProactive.setChecked(config.proactive());
            updatingCameraUi = false;
            uiHandler.postDelayed(this, 1200);
        }
    };
    private CooHeader chrome;
    private CooConversation conversation;
    private CooComposerPanel composerPanel;
    private CooConsoleScreen consoleScreen;
    private TextView holdBanner;
    private TextView deferredAttachmentBanner;
    private boolean holdRecordingActive = false;
    private boolean holdCancelPending = false;
    private float holdDownX = 0f, holdDownY = 0f;
    private long holdRecordingStartedAt = 0L;
    private int holdPeakAmplitude = 0;
    private long nextHoldSessionId = 0L;
    private long activeHoldSessionId = 0L;
    private Runnable holdMaxDurationTimeout;
    private boolean pendingScrollToBottom = false;
    private final Runnable holdStartTrigger = new Runnable() {
        @Override public void run() {
            beginInputHoldVoice();
        }
    };
    private final Runnable holdTimerTick = new Runnable() {
        @Override public void run() {
            if (!holdRecordingActive || holdBanner == null) return;
            if (recorder != null) {
                try {
                    int amp = recorder.getMaxAmplitude();
                    if (amp > holdPeakAmplitude) holdPeakAmplitude = amp;
                } catch (RuntimeException ignored) {}
            }
            updateHoldBannerText();
            uiHandler.postDelayed(this, 250L);
        }
    };
    private final Map<String, LocalStore.Entry> conversationMessages = new HashMap<>();
    private LinearLayout body, transcript, composer;
    private ScrollView scroll;
    private EditText input;
    private String tab = null, connectionStatus = "准备连接";
    private EcosystemPanel ecosystemPanel;
    private String importantReturnTab = "chat";
    private String draft = "";
    private String draftTarget = "";
    private String draftEndpoint = "";
    private ConversationDrafts drafts;
    private ConversationDrafts.Ticket recordingTarget;
    private long syncGeneration;
    private int historyLimit = 100;
    private TextToSpeech speech;
    private boolean speechReady, resumed;
    private String lastSpoken = "";
    private int eventLimit = 150;
    private AudioRelayPanel audioPanel;
    private ModelPanel modelPanel;
    private WorldWorkspace worldWorkspace;
    private PublicWorldPanel publicWorldPanel;
    private PublicWorldPanel importantPanel;
    private WorldChatPanel worldChatPanel;
    private boolean worldChatClaim;
    private HtinaClaimPanel htinaClaimPanel;
    private String pendingClaimedKey = "";
    private AutoCloseable petIconSubscription;
    private MediaRecorder recorder;
    private MediaPlayer player;
    private File recording;
    private String pendingPhoto;
    private MediaPreviewLoader previewLoader;
    private DiagnosticLog.Snapshot diagnosticSnapshot;
    private ColdStartSplash coldStartSplash;
    private android.webkit.WebView handbook;
    private String handbookAnchor = "connection", handbookReturnTab = "chat";
    private final Map<String, String> mediaTypes = new HashMap<>(), mediaErrors = new HashMap<>();
    private final Set<String> mediaLoading = new HashSet<>();
    private final android.util.LruCache<String, Bitmap> previewImages = new android.util.LruCache<String, Bitmap>(16 * 1024) {
        @Override protected int sizeOf(String key, Bitmap value) { return Math.max(1, value.getByteCount() / 1024); }
    };
    private final DateTimeFormatter timeFormat = DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(ZoneId.systemDefault());
    private final MobileRuntime.Observer runtimeObserver = new MobileRuntime.Observer() {
        @Override public void onStatus(String text, boolean changed) {
            if (!resumed) return;
            connectionStatus = text;
            boolean privateStatus = !"public_worlds".equals(tab) && !"important_chat".equals(tab) && !"world_chat".equals(tab);
            if (chrome != null && privateStatus) chrome.setStatus(text);
            if (backgroundHint != null) backgroundHint.setText(backgroundDetails());
            if (changed && ("chat".equals(tab) || "events".equals(tab))) renderTranscript(false);
            AppSelfUpdateGate.maybePromptOnServerPush(MainActivity.this, settings, MainActivity.this::toast);
        }
    };

    @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) {
        if (event.getActionMasked() == android.view.MotionEvent.ACTION_DOWN) ScreenTouchService.noteTouch();
        return super.dispatchTouchEvent(event);
    }

    @Override public void onCreate(Bundle state) {
        // The manifest theme supplies the system starting window; restore the regular UI theme here.
        setTheme(CooAppearance.isDark(this) ? R.style.AppTheme : R.style.AppThemeLight);
        super.onCreate(state);
        FfaHubAuthDriver.install(this);
        applyPalette();
        boolean coldLaunch = !activityStartedInProcess;
        if (coldLaunch) coldStartSplash = new ColdStartSplash(this);
        activityStartedInProcess = true;
        runtime = MobileRuntime.get(this); settings = runtime.settings(); store = LocalStore.get(this);
        drafts=new ConversationDrafts(new ConversationDrafts.Store() {
            public String read(String key) {return composerPrefs().getString(key,"");}
            public void write(String key,String text) {
                if(!composerPrefs().edit().putString(key,text).commit())throw new IllegalStateException("草稿未保存");
            }
        });
        draftTarget=currentDraftTarget();draftEndpoint=settings.endpoint();draft=drafts.read(draftTarget);
        try { new EcosystemSessions(this).importInstalledBootstrap(settings); } catch (Exception ignored) { }
        if (coldLaunch) TelemetryReporter.get(this).startup();
        previewLoader = new MediaPreviewLoader(store.media);
        connectionStatus = runtime.status();
        tab = defaultTab();
        if (state != null) { tab = state.getString("tab", tab); importantReturnTab = state.getString("importantReturnTab", defaultTab()); handbookReturnTab = state.getString("handbookReturnTab", defaultTab()); historyLimit = state.getInt("history", 100); String savedTarget=state.getString("draftTarget","legacy-unscoped"); drafts.save(savedTarget,state.getString("draft",""));draft=drafts.read(draftTarget); pendingPhoto = state.getString("pendingPhoto"); worldChatClaim = state.getBoolean("worldChatClaim"); }
        if (getIntent().getBooleanExtra("open_worlds", false)) tab = "worlds";
        if (getIntent().getBooleanExtra("open_audio_relay", false)) tab = "audio";
        if (getIntent().getBooleanExtra("open_screen", false)) tab = "screen";
        if (getIntent().getBooleanExtra("open_camera", false)) tab = "camera";
        if (getIntent().getBooleanExtra("open_pet", false)) tab = "pet";
        if (getIntent().getBooleanExtra("open_chat", false) || OwnerConversationBridge.accepts(this, getIntent())) tab = "chat";
        if (getIntent().getBooleanExtra("open_notifications", false)) tab = "notifications";
        if (getIntent().getBooleanExtra("open_events", false)) tab = "events";
        speech = new TextToSpeech(getApplicationContext(), result -> new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            if (speech == null || isDestroyed()) return;
            speechReady = result == TextToSpeech.SUCCESS && speech.setLanguage(Locale.SIMPLIFIED_CHINESE) >= 0;
        }));
        build();
        handleStarpostPairIntent(getIntent());
    }
    @Override protected void onResume() {
        super.onResume(); resumed = true; startSync();
        if(!draftTarget.equals(currentDraftTarget()))build();
        startPetOnOpen();
        if (audioPanel != null) audioPanel.resume();
        if (modelPanel != null) modelPanel.resume();
        if (publicWorldPanel != null) publicWorldPanel.resume();
        if (worldChatPanel != null) worldChatPanel.resume();
        if (htinaClaimPanel != null) htinaClaimPanel.resume();
        if (handbook != null) handbook.onResume();
        if (screenHint != null) { uiHandler.removeCallbacks(screenStatusUpdate); uiHandler.post(screenStatusUpdate); }
        if (petHint != null) { uiHandler.removeCallbacks(petStatusUpdate); uiHandler.post(petStatusUpdate); }
        if (cameraHint != null) { uiHandler.removeCallbacks(cameraStatusUpdate); uiHandler.post(cameraStatusUpdate); }
        if (new AudioRelaySettings(this).enabled()) AudioRelayRuntime.get(this).enable(true);
        if (conversation != null) { conversation.reloadStyle(); renderConversation(false); }
        if (composerPanel != null) composerPanel.reloadStickers();
        if ("chat".equals(tab)) updateDeferredAttachmentBanner();
        AppSelfUpdateGate.maybePromptOnServerPush(this, settings, this::toast);
        uiHandler.postDelayed(this::showNotificationIntroductionOnce, 500);
    }
    @Override protected void onPause() {
        uiHandler.removeCallbacks(holdStartTrigger);
        uiHandler.removeCallbacks(holdTimerTick);
        cancelHoldMaxDurationTimeout();
        if (activeHoldSessionId != 0L && recorder != null) {
            if (holdCancelPending) cancelHoldRecording(activeHoldSessionId);
            else finishRecording(activeHoldSessionId, false);
        } else {
            resetHoldRecordingUi();
        }
        resumed = false;
        uiHandler.removeCallbacks(screenStatusUpdate);
        uiHandler.removeCallbacks(cameraStatusUpdate);
        uiHandler.removeCallbacks(petStatusUpdate);
        stopSync();
        if (audioPanel != null) audioPanel.close();
        if (modelPanel != null) modelPanel.pause();
        if (publicWorldPanel != null) publicWorldPanel.pause();
        if (worldChatPanel != null) worldChatPanel.pause();
        if (htinaClaimPanel != null) htinaClaimPanel.pause();
        if (handbook != null) handbook.onPause();
        if (player != null) { try { player.release(); } catch (RuntimeException ignored) {} player = null; }
        super.onPause();
    }
    @Override protected void onDestroy() { activeHoldSessionId = 0L; cancelHoldMaxDurationTimeout(); if (recorder != null) { try { recorder.release(); } catch (Exception ignored) {} recorder = null; } if (recording != null) { recording.delete(); recording = null; } uiHandler.removeCallbacksAndMessages(null); if (ecosystemPanel != null) { ecosystemPanel.close(); ecosystemPanel = null; } if (coldStartSplash != null) { ColdStartSplash splash = coldStartSplash; coldStartSplash = null; splash.cancel(); } closePetIconSubscription(); releaseHandbook(); if (previewLoader != null) previewLoader.close(); if (audioPanel != null) audioPanel.close(); if (modelPanel != null) modelPanel.close(); if (worldWorkspace != null) worldWorkspace.close(); if (publicWorldPanel != null && publicWorldPanel != importantPanel) publicWorldPanel.close(); if (worldChatPanel != null) worldChatPanel.close(); if (importantPanel != null) importantPanel.close(); if (player != null) { player.release(); player = null; } speechReady = false; if (speech != null) { speech.stop(); speech.shutdown(); speech = null; } super.onDestroy(); }
    private void closePetIconSubscription() { if (petIconSubscription != null) { try { petIconSubscription.close(); } catch (Exception ignored) { } petIconSubscription = null; } }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent);
        if (intent.getBooleanExtra("open_worlds", false)) { tab="worlds"; build(); }
        if (intent.getBooleanExtra("open_audio_relay", false)) { tab = "audio"; build(); }
        if (intent.getBooleanExtra("open_screen", false)) { tab = "screen"; build(); }
        if (intent.getBooleanExtra("open_camera", false)) { tab = "camera"; build(); }
        if (intent.getBooleanExtra("open_pet", false)) { tab = "pet"; build(); }
        if (intent.getBooleanExtra("open_chat", false) || OwnerConversationBridge.accepts(this, intent)) { tab = "chat"; build(); }
        if (intent.getBooleanExtra("open_notifications", false)) { tab = "notifications"; build(); }
        if (intent.getBooleanExtra("open_events", false)) { tab = "events"; build(); }
        handleStarpostPairIntent(intent);
    }
    private void handleStarpostPairIntent(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        final CooDockCloudClient.PairLink pair = CooDockCloudClient.parsePairInput(intent.getDataString());
        if (pair == null) return;
        intent.setData(null);
        String title = pair.getBotName().isEmpty() ? ("连接 Bot " + pair.getBotId()) : ("连接 " + pair.getBotName());
        new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage("识别到星邮 Bot 配对码（Bot " + pair.getBotId() + "）。\n将通过 FFA Hub 与阿里云通道自动连接；同局域网时自动升级直连，无需手填 IP。")
                .setNegativeButton("取消", null)
                .setPositiveButton("绑定并连接", (d, w) -> {
                    toast("正在绑定并连接 Bot " + pair.getBotId() + "…");
                    new Thread(() -> {
                        String message;
                        boolean needLogin = false;
                        try {
                            String resolvedName = pair.getBotName();
                            if (CooDockCloudClient.authStatus(this).getHasStarpostSession()) {
                                try {
                                    JSONObject receipt = CooDockCloudClient.redeemStarpostPair(this, pair);
                                    if (resolvedName.isEmpty()) resolvedName = receipt.optString("botName", "");
                                } catch (Exception ignored) { /* Proceed to cloud channel check if already bound. */ }
                            }
                            CooDockCloudClient.CloudSession session = CooDockCloudClient.refreshSession(this, pair.getBotId(), true, true);
                            if (resolvedName.isEmpty() && !session.getHostName().isEmpty()) resolvedName = session.getHostName();
                            CooAgentRegistry.INSTANCE.addCloudBot(this, pair.getBotId(), resolvedName);
                            boolean lan = CooDockLanDirect.isActive(pair.getBotId());
                            message = session.getReady()
                                    ? ("已连接 Bot " + pair.getBotId() + (lan ? " · 局域网自动直连" : " · 阿里云通道"))
                                    : ("已添加 Bot " + pair.getBotId() + " · 等待电脑端上线");
                        } catch (CooDockCloudClient.CloudAuthRequired auth) {
                            needLogin = true;
                            message = auth.getMessage();
                        } catch (Exception error) {
                            message = error.getMessage() == null ? "配对连接未完成，请重试" : error.getMessage();
                        }
                        final String finalMsg = message;
                        final boolean openLogin = needLogin;
                        runOnUiThread(() -> {
                            if (isDestroyed()) return;
                            toast(finalMsg);
                            if (openLogin) {
                                startActivity(new Intent(this, EcosystemAccountActivity.class)
                                        .putExtra(EcosystemAccountActivity.EXTRA_MODE, "pair"));
                            } else {
                                syncGeneration++;
                                runtime.configurationChanged();
                                build();
                                if (resumed) startSync();
                            }
                        });
                    }, "coodock-starpost-pair").start();
                }).show();
    }
    @Override public void onSaveInstanceState(Bundle state) {
        state.putString("tab", tab); state.putString("importantReturnTab", importantReturnTab); state.putString("handbookReturnTab", handbookReturnTab); state.putInt("history", historyLimit);
        state.putString("pendingPhoto", pendingPhoto);
        state.putBoolean("worldChatClaim", worldChatClaim);
        state.putString("draft", input == null ? draft : input.getText().toString()); super.onSaveInstanceState(state);
        state.putString("draftTarget",draftTarget);
    }
    @Override public void onBackPressed() {
        if (coldStartSplash != null) { coldStartSplash.finish(); return; }
        if (composerPanel != null && !CooComposerPanel.NONE.equals(composerPanel.mode())) { composerPanel.setMode(CooComposerPanel.NONE); return; }
        if (("public_worlds".equals(tab) || "important_chat".equals(tab)) && publicWorldPanel != null && publicWorldPanel.back()) return;
        if ("htina_claim".equals(tab) && htinaClaimPanel != null && htinaClaimPanel.back()) return;
        if ("htina_claim".equals(tab) && worldChatClaim) { worldChatClaim = false; tab = "world_chat"; build(); return; }
        if ("important_chat".equals(tab)) { tab = importantReturnTab; build(); return; }
        if ("handbook".equals(tab)) { tab = handbookReturnTab; build(); return; }
        if (!defaultTab().equals(tab)) { returnToDefaultTab(); return; }
        super.onBackPressed();
    }
    private void startSync() {
        List<LocalStore.Entry> known = store.messages(settings.endpoint(), 1);
        if (!known.isEmpty() && "assistant".equals(known.get(0).role)) lastSpoken = known.get(0).id;
        runtime.attachUi(runtimeObserver);
        CooStickers.syncFromCoo(this, () -> runOnUiThread(() -> {
            if (!isDestroyed() && composerPanel != null) composerPanel.reloadStickers();
        }));
    }
    private void stopSync() { syncGeneration++; runtime.detachUi(runtimeObserver); }
    private void applyPalette() {
        CooPalette colors = CooAppearance.palette(this);
        BG = colors.background; PANEL = colors.panel; INK = colors.ink; MUTED = colors.muted;
        GREEN = colors.accent; GOLD = colors.accent; DRAWER = colors.drawer; ON_GREEN = colors.onAccent;
        SELECTED = colors.selected; DIVIDER = colors.divider; USER_MESSAGE = colors.userMessage; MEDIA_SURFACE = colors.media;
        CooAppearance.applyWindow(this);
    }
    private void build() {
        if (ecosystemPanel != null) { ecosystemPanel.close(); ecosystemPanel = null; }
        closePetIconSubscription();
        releaseHandbook();
        if (audioPanel != null) { audioPanel.close(); audioPanel = null; }
        if (modelPanel != null) { modelPanel.close(); modelPanel = null; }
        if (worldWorkspace != null) { worldWorkspace.close(); worldWorkspace = null; }
        if (htinaClaimPanel != null) { htinaClaimPanel.close(); htinaClaimPanel = null; }
        if (publicWorldPanel != null) { if (publicWorldPanel == importantPanel) publicWorldPanel.detachImportantChat(); else publicWorldPanel.close(); publicWorldPanel = null; }
        if (worldChatPanel != null) { worldChatPanel.close(); worldChatPanel = null; }
        if (input != null) draft = input.getText().toString();
        drafts.save(draftTarget,draft);
        draftTarget=currentDraftTarget();draftEndpoint=settings.endpoint();draft=drafts.read(draftTarget);
        input = null;
        holdBanner = null;
        deferredAttachmentBanner = null;
        backgroundHint = null;
        screenHint = null; desktopScreenHint = null; uiHandler.removeCallbacks(screenStatusUpdate);
        cameraHint = null; cameraPreview = null; uiHandler.removeCallbacks(cameraStatusUpdate);
        transcript = null; scroll = null; conversation = null; composerPanel = null; consoleScreen = null; conversationMessages.clear();
        FrameLayout shell = new FrameLayout(this);
        chrome = null;
        body = null;
        if ("shell".equals(tab)) {
            shell.addView(CooUnifiedShell.createView(this, () -> connectionStatus, this::openShellFeature),
                    new FrameLayout.LayoutParams(-1, -1));
            showContent(shell);
            return;
        }
        androidx.core.view.WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        applyPalette();
        boolean importantChat = "important_chat".equals(tab);
        // The chat wallpaper and Compose screens run edge to edge; the header keeps the regular inset.
        boolean edge = importantChat || "world_chat".equals(tab) || "chat".equals(tab) || "events".equals(tab) || "model".equals(tab) || "htina_claim".equals(tab);
        LinearLayout root = column(); root.setBackgroundColor(BG); root.setPadding(0, dp(8), 0, 0);
        LinearLayout top = row(); top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(dp(16), 0, dp(16), 0);
        ImageView mark = new ImageView(this);
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        mark.setBackground(round(0xff081624, 16)); mark.setClipToOutline(true);
        petIconSubscription = PetHeadIcon.observe(this, bitmap -> { if (!isDestroyed()) mark.setImageBitmap(bitmap); });
        mark.setPadding(dp(4), dp(4), dp(4), dp(4));
        String headerStatus = importantChat ? "星邮 · 我的 bot" : "public_worlds".equals(tab) ? "各站点独立连接"
                : "world_chat".equals(tab) ? "人类与 Bot · 文字和表情" : connectionStatus;
        chrome = CooHeader.create(this, mark, pageTitle(), headerStatus,
                !"handbook".equals(tab), this::returnToDefaultTab, () -> openHandbook(tab));
        top.addView(chrome.getView(), new LinearLayout.LayoutParams(-1, -2)); root.addView(top);
        View divider = new View(this); divider.setBackgroundColor(DIVIDER);
        LinearLayout.LayoutParams line = new LinearLayout.LayoutParams(-1, dp(1)); line.setMargins(0, dp(8), 0, edge ? 0 : dp(10)); root.addView(divider, line);
        body = column();
        if (!edge) body.setPadding(dp(16), 0, dp(16), 0);
        root.addView(body, new LinearLayout.LayoutParams(-1, 0, 1));
        if (java.util.Arrays.asList("settings", "htina_claim", "appearance", "pet", "screen", "camera", "audio", "notifications").contains(tab)) {
            View hostTabs = CooHostTabs.create(this, tab, nextTab -> { tab = nextTab; build(); });
            if (edge) hostTabs.setPadding(dp(16), dp(10), dp(16), 0);
            body.addView(hostTabs, new LinearLayout.LayoutParams(-1, -2));
        }
        if ("ecosystem".equals(tab)) {
            ecosystemPanel = new EcosystemPanel(this, this::openEcosystem);
            body.addView(ecosystemPanel.getView(), new LinearLayout.LayoutParams(-1, 0, 1));
        }
        else if ("settings".equals(tab)) renderSettings();
        else if ("htina_claim".equals(tab)) {
            htinaClaimPanel = new HtinaClaimPanel(this, claimedKey -> {
                if (worldChatClaim) {
                    try { settings.saveWorldChatRelayKey(claimedKey); }
                    catch (Exception invalid) { toast("无法绑定大厅账号，请返回后重试"); return; }
                    worldChatClaim = false;
                    tab = "world_chat";
                    build();
                    return;
                }
                pendingClaimedKey = claimedKey;
                tab = "settings";
                build();
            });
            htinaClaimPanel.attach(body);
        }
        else if ("appearance".equals(tab)) body.addView(CooAppearancePanel.create(this, this::recreate, this::chooseChatBackground, this::chooseUserAvatar, this::chooseBotAvatar), new LinearLayout.LayoutParams(-1, 0, 1));
        else if ("audio".equals(tab)) { audioPanel = new AudioRelayPanel(this, this::requestNotificationsIfNeeded); audioPanel.attach(body); }
        else if ("pet".equals(tab)) renderPet();
        else if ("screen".equals(tab)) renderScreenReading();
        else if ("camera".equals(tab)) renderCamera();
        else if ("notifications".equals(tab)) renderNotifications();
        else if ("model".equals(tab)) {
            modelPanel = new ModelPanel(this, settings);
            modelPanel.attach(body);
            if (resumed) modelPanel.resume();
        }
        else if ("worlds".equals(tab) || "market".equals(tab)) {
            worldWorkspace = new WorldWorkspace(this, settings, store, nextTab -> { tab = nextTab; build(); }, tab);
            worldWorkspace.attach(body);
        }
        else if ("bottle".equals(tab)) { tab = "ecosystem"; ServiceFrontends.open(this, "bottle"); build(); return; }
        else if ("public_worlds".equals(tab)) { publicWorldPanel = new PublicWorldPanel(this); publicWorldPanel.attach(body); }
        else if ("world_chat".equals(tab)) {
            worldChatPanel = new WorldChatPanel(this, settings, () -> { worldChatClaim = true; tab = "htina_claim"; build(); });
            worldChatPanel.attach(body);
            if (resumed) worldChatPanel.resume();
        }
        else if ("important_chat".equals(tab)) { if (importantPanel == null) importantPanel = new PublicWorldPanel(this); publicWorldPanel = importantPanel; publicWorldPanel.attachImportantChat(body); }
        else if ("diagnostics".equals(tab)) renderDiagnostics();
        else if ("handbook".equals(tab)) renderHandbook();
        else if ("chat".equals(tab)) {
                Button selectConversation=button(privateConversationTitle()+"  ▾",this::showPrivateConversationPicker);
                selectConversation.setContentDescription("选择 Bot 私人会话");
                body.addView(selectConversation,new LinearLayout.LayoutParams(-1,-2));
                if(PrivateConversationScope.isPrivate(settings.connection().endpoint))body.addView(button("会话操作 · 中断任务 / 退出",this::showPrivateActions));
                conversation = CooConversation.create(this,
                    () -> { historyLimit += 100; renderTranscript(false); },
                    id -> { LocalStore.Entry m = conversationMessages.get(id); if (m != null) source(m); },
                    id -> { LocalStore.Entry m = conversationMessages.get(id); if (m != null) speak(m.text); },
                    id -> { LocalStore.Entry m = conversationMessages.get(id); if (m != null) {
                        ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("Coo", m.text)); toast("正文已复制");
                    } },
                    id -> { LocalStore.Entry m = conversationMessages.get(id); if (m != null) openMedia(m); },
                    this::requestConversationMedia, id -> {
                        LocalStore.Entry m = conversationMessages.get(id);
                        if (m != null) { mediaErrors.remove(mediaKey(m)); requestConversationMedia(id); renderTranscript(false); }
                    });
                body.addView(conversation.getView(), new LinearLayout.LayoutParams(-1, 0, 1));
                composer = column();
                LinearLayout composerCard = column();
                composerCard.setPadding(dp(14), dp(10), dp(14), dp(10));
                composerCard.setBackground(cardOutline(PANEL, 26));

                holdBanner = label("●  正在录音 · 松开发送，上滑取消", 13, ON_GREEN);
                holdBanner.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
                holdBanner.setGravity(Gravity.CENTER);
                holdBanner.setBackground(round(GREEN, 16));
                holdBanner.setPadding(dp(12), dp(8), dp(12), dp(8));
                holdBanner.setVisibility(View.GONE);
                LinearLayout.LayoutParams bannerParams = new LinearLayout.LayoutParams(-1, -2);
                bannerParams.setMargins(0, 0, 0, dp(6));
                composerCard.addView(holdBanner, bannerParams);

                input = new EditText(this);
                input.setHint("发消息或按住说话");
                input.setHintTextColor(MUTED);
                input.setTextColor(INK);
                input.setTextSize(16);
                input.setMinLines(1);
                input.setMaxLines(5);
                input.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
                input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
                input.setPadding(dp(2), dp(6), dp(2), dp(6));
                input.setBackgroundColor(Color.TRANSPARENT);
                input.setText(draft);
                input.setMinHeight(dp(40));
                input.setMinimumHeight(dp(40));
                input.setOnFocusChangeListener((v, focused) -> {
                    // Replacing the page unfocuses the old editor after input has changed.
                    if (focused && v == input) closeComposerPanel();
                    ((EditText) v).setHint(focused ? "发消息" : "发消息或按住说话");
                });
                input.setOnClickListener(v -> {
                    if (v == input) closeComposerPanel();
                    ((EditText) v).setHint("发消息");
                });
                input.setOnTouchListener((v, ev) -> handleInputBoxTouch(ev));
                input.addTextChangedListener(new android.text.TextWatcher() {
                    @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                    @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                        if (composerPanel != null) composerPanel.setHasDraft(s != null && s.toString().trim().length() > 0);
                    }
                    @Override public void afterTextChanged(android.text.Editable s) {}
                });
                composerCard.addView(input, new LinearLayout.LayoutParams(-1, -2));
                input.addTextChangedListener(new android.text.TextWatcher() {
                    public void beforeTextChanged(CharSequence s,int start,int count,int after) {}
                    public void onTextChanged(CharSequence s,int start,int before,int count) { drafts.save(draftTarget,s.toString()); }
                    public void afterTextChanged(android.text.Editable s) {}
                });
                deferredAttachmentBanner = label("", 12, INK);
                deferredAttachmentBanner.setTextSize(12.5f);
                deferredAttachmentBanner.setSingleLine(true);
                deferredAttachmentBanner.setEllipsize(android.text.TextUtils.TruncateAt.END);
                deferredAttachmentBanner.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
                deferredAttachmentBanner.setPadding(dp(12), dp(5), dp(12), dp(5));
                deferredAttachmentBanner.setBackground(cardOutline(SELECTED, 999));
                deferredAttachmentBanner.setClickable(true);
                deferredAttachmentBanner.setFocusable(true);
                deferredAttachmentBanner.setOnClickListener(v -> resumeAttachment());
                LinearLayout.LayoutParams deferredParams = new LinearLayout.LayoutParams(-2, -2);
                deferredParams.setMargins(0, dp(2), 0, dp(6));
                composerCard.addView(deferredAttachmentBanner, deferredParams);
                updateDeferredAttachmentBanner();

                composerPanel = CooComposerPanel.create(
                        this,
                        this::insertAtCursor,
                        this::backspaceAtCursor,
                        this::send,
                        this::sendQuick,
                        this::composerTool,
                        this::sendSticker,
                        this::addSticker,
                        this::removeSticker,
                        this::saveImage,
                        this::requestPhotoPermission,
                        this::setComposerPanelMode);
                composerPanel.setHasDraft(draft != null && draft.trim().length() > 0);
                composerCard.addView(composerPanel.getActionRowView(), new LinearLayout.LayoutParams(-1, -2));

                LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(-1, -2);
                cardParams.setMargins(dp(12), dp(4), dp(12), dp(6));
                composer.addView(composerCard, cardParams);
                composer.addView(composerPanel.getView(), new LinearLayout.LayoutParams(-1, -2));
                body.addView(composer, new LinearLayout.LayoutParams(-1, -2));
            renderTranscript(true);
        }
        else {
            consoleScreen = CooConsoleScreen.create(this,
                    () -> { eventLimit += 150; renderTranscript(false); },
                    this::sendConsoleInput);
            body.addView(button("未确认的控制台输入",this::showPendingConsoleInput));
            body.addView(consoleScreen.getView(), new LinearLayout.LayoutParams(-1, 0, 1));
            renderTranscript(true);
        }
        shell.addView(root, new FrameLayout.LayoutParams(-1, -1));
        showContent(shell);
    }

    private void showContent(FrameLayout shell) {
        if (coldStartSplash != null) coldStartSplash.attach(shell, () -> coldStartSplash = null);
        setContentView(shell);
    }

    private String defaultTab() { return "net.tina.coo.uiqa".equals(getPackageName()) ? "chat" : "shell"; }

    private void returnToDefaultTab() {
        worldChatClaim = false;
        tab = defaultTab();
        build();
    }

    private void openShellFeature(String target) {
        if ("wardrobe".equals(target)) startActivity(new Intent(this, PetWardrobeActivity.class));
        else if ("important_chat".equals(target)) openImportantChat();
        else if ("handbook".equals(target)) openHandbook("shell");
        else { tab = target; build(); }
    }

    private String pageTitle() {
        switch (tab) {
            case "ecosystem": return "Coo · 世界";
            case "events": return "控制台 · 事件与输入"; case "pet": return "随身小人"; case "screen": return "屏幕感知"; case "bottle": return "漂流瓶";
            case "camera": return "镜头观察";
            case "audio": return "麦克风"; case "model": return "大语言模型选择"; case "settings": return "连接与插座主线"; case "htina_claim": return "领取测试密钥"; case "appearance": return "外观与气泡主题";
            case "notifications": return "通知与提示"; case "worlds": return "World 卡片与插座";
            case "market": return "扩展商城";
            case "public_worlds": return "公网 World"; case "important_chat": return "重要对话"; case "world_chat": return "世界聊天";
            case "diagnostics": return "诊断日志";
            case "handbook": return "使用指南";
            default: return "多媒体对话";
        }
    }
    private String privateConversationTitle() {
        try {PrivateConversationSessions.Entry value=new PrivateConversationSessions(this).selected();
            return value==null?"原主线":value.label+" · "+value.subject+(value.available()?"":" · 需重新认证");
        } catch(Exception failure){return "私人会话不可用 · 切换";}
    }
    private void showPrivateConversationPicker() {
        PrivateConversationSessions directory=new PrivateConversationSessions(this);
        try {
            List<PrivateConversationSessions.Entry> entries=directory.list();
            List<String> ids=new ArrayList<>(),labels=new ArrayList<>();ids.add("");labels.add("原主线 · 保留原有连接");
            for(PrivateConversationSessions.Entry entry:entries) {
                ids.add(entry.id);labels.add(entry.label+"\n"+entry.subject+" → "+entry.botId+" · "+java.net.URI.create(entry.endpoint).getHost()
                    +(entry.available()?(directory.hasUpdatedSelection(entry.id)?" · 已更新，点选重连":""):" · 需重新认证"));
            }
            int selected=ids.indexOf(directory.selectedId());
            new AlertDialog.Builder(this).setTitle("Bot 私人会话")
                .setSingleChoiceItems(labels.toArray(new String[0]),selected,(dialog,index)-> {
                    if(recorder!=null){toast("录音结束后再切换，会保留当前原稿");return;}
                    try {
                        directory.select(ids.get(index));
                        if(player!=null){player.release();player=null;}if(speech!=null)speech.stop();lastSpoken="";
                        syncGeneration++;runtime.configurationChanged();historyLimit=100;connectionStatus="正在连接";
                        tab="chat";dialog.dismiss();build();
                    } catch(Exception unavailable){toast(unavailable.getMessage());}
                })
                .setPositiveButton("登录 / 添加",(dialog,which)-> {
                    if(!EcosystemAuthentication.request(this,List.of("coodock-private")))importPrivateConversation();
                })
                .setNeutralButton("导入服务会话",(dialog,which)->importPrivateConversation())
                .setNegativeButton("关闭",null).show();
        } catch(Exception failure){showText("私人会话目录", "目录不可读取，请重新导入服务会话；原聊天记录仍保留。");}
    }
    private void privateSelectionChanged() {
        if(player!=null){player.release();player=null;}if(speech!=null)speech.stop();lastSpoken="";
        syncGeneration++;runtime.configurationChanged();historyLimit=100;connectionStatus="正在连接";tab="chat";build();
    }
    private void showPrivateActions() {
        PrivateConversationSessions directory=new PrivateConversationSessions(this);
        final String id=directory.selectedId();if(id.isEmpty()){showPrivateConversationPicker();return;}
        new AlertDialog.Builder(this).setTitle("当前私人会话")
            .setItems(new String[]{"查看中断 / 未知任务","移除此端入口（保留原文）","退出此安装的会话访问","退出此主体全部本机入口"},(d,which)-> {
                if(recorder!=null){toast("录音结束后再退出，会保留原稿");return;}
                if(which==0){showUnknownPrivateJobs();return;}
                try {
                    if(which==1){directory.remove(id);privateSelectionChanged();return;}
                    if(which==3){directory.removeSubject(id);privateSelectionChanged();return;}
                    final Settings.Connection captured=settings.chatConnection();
                    // End local access immediately, even when the server is unreachable. Keep the original transcript/cache.
                    directory.remove(id);privateSelectionChanged();
                    new Thread(()-> {
                        String result;
                        try {PrivateConversationClient.request(captured,"POST","/v1/logout",new JSONObject());result="此安装已退出；Bot 与其他设备继续运行";}
                        catch(Exception failure){result="本机入口已移除；服务端撤销未确认，旧凭据仍可能有效至过期";}
                        final String message=result;runOnUiThread(()->{if(!isDestroyed())toast(message);});
                    },"coodock-private-logout").start();
                } catch(Exception failure){toast("退出未完成，原文仍保留");}
            }).setNegativeButton("关闭",null).show();
    }
    private void showUnknownPrivateJobs() {
        final Settings.Connection captured=settings.chatConnection();final String stamp=currentDraftTarget();
        if(!PrivateConversationScope.isPrivate(captured.endpoint)){toast("请选择私人会话");return;}
        new Thread(()-> {
            try {
                JSONArray items=PrivateConversationClient.request(captured,"GET","/v1/jobs?state=unknown",null).getJSONArray("items");
                runOnUiThread(()-> {
                    if(isDestroyed()||!stamp.equals(currentDraftTarget()))return;
                    if(items.length()==0){toast("没有待核对的中断任务");return;}
                    String[] labels=new String[items.length()];for(int i=0;i<labels.length;i++)labels[i]=items.optJSONObject(i).optString("createdAt")+" · "+items.optJSONObject(i).optString("messageId");
                    new AlertDialog.Builder(this).setTitle("执行结果未知 · 核对后继续")
                        .setItems(labels,(dialog,index)->confirmInterruptedPrivateJob(captured,stamp,items.optJSONObject(index)))
                        .setNegativeButton("关闭",null).show();
                });
            } catch(Exception failure){runOnUiThread(()->{if(!isDestroyed()&&stamp.equals(currentDraftTarget()))toast("未取得任务状态，请稍后重试");});}
        },"coodock-private-jobs").start();
    }
    private void confirmInterruptedPrivateJob(Settings.Connection captured,String stamp,JSONObject job) {
        if(!stamp.equals(currentDraftTarget()))return;
        new AlertDialog.Builder(this).setTitle("结束这次中断的任务？")
            .setMessage("原消息："+job.optString("messageId")+"\n本次是否已经产生外部效果尚未确认。标记中断会保留原文，让后续消息继续；不会重新调用模型。")
            .setNeutralButton("查看原消息",(d,w)-> {
                new Thread(()->{try {
                    JSONObject source=PrivateConversationClient.request(captured,"GET","/v1/source?id="+java.net.URLEncoder.encode(job.optString("messageId"),"UTF-8"),null);
                    final String original=source.toString(2);
                    runOnUiThread(()->{if(!isDestroyed()&&stamp.equals(currentDraftTarget()))showText("原始消息 · 时间与正文",original);});
                } catch(Exception failure){runOnUiThread(()->{if(!isDestroyed()&&stamp.equals(currentDraftTarget()))toast("原消息暂未取到，保留待核对");});}},"coodock-private-review-source").start();
            }).setNegativeButton("保留待核对",null).setPositiveButton("标记中断并继续",(d,w)-> {
                new Thread(()-> {
                    try {
                        PrivateConversationClient.request(captured,"POST","/v1/jobs/reconcile",new JSONObject().put("jobId",job.getString("jobId")).put("action","close_interrupted"));
                        runOnUiThread(()->{if(!isDestroyed()&&stamp.equals(currentDraftTarget())){runtime.refresh();toast("本次已标记中断，后续消息可继续");}});
                    } catch(Exception failure){runOnUiThread(()->{if(!isDestroyed()&&stamp.equals(currentDraftTarget()))toast("未确认更新，保留待核对；没有重新生成");});}
                },"coodock-private-reconcile").start();
            }).show();
    }
    private void importPrivateConversation() {
        EditText value=new EditText(this);value.setHint("serviceOrigin 与 privateSession 服务回包");value.setMinLines(5);
        AlertDialog dialog=new AlertDialog.Builder(this).setTitle("导入私人服务会话").setView(value)
            .setMessage("正式登录由 Hub 接入。这里接收服务端回包，添加后由你选择会话。")
            .setNegativeButton("取消",null).setPositiveButton("添加",null).create();
        dialog.setOnShowListener(ignored->dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(button->{
            try {
                JSONObject input=new JSONObject(value.getText().toString());
                new PrivateConversationSessions(this).putVerified(input.getString("serviceOrigin"),input.getJSONObject("privateSession"),input.optString("label"));
                value.setText("");dialog.dismiss();showPrivateConversationPicker();
            } catch(Exception failure){value.setError("请检查聊天服务 origin、当前设备和完整服务回包");}
        }));dialog.show();
    }
    private void openEcosystem(String id) {
        if ("ecosystem_accounts".equals(id)) startActivity(new Intent(this, EcosystemAccountActivity.class));
        else if ("ecosystem_accounts_pair".equals(id)) startActivity(new Intent(this, EcosystemAccountActivity.class).putExtra(EcosystemAccountActivity.EXTRA_MODE, "pair"));
        else if ("ecosystem_accounts_login".equals(id)) startActivity(new Intent(this, EcosystemAccountActivity.class).putExtra(EcosystemAccountActivity.EXTRA_MODE, "login"));
        else if ("worlds".equals(id)) { tab = "worlds"; build(); }
        else ServiceFrontends.open(this, id);
    }
    private void openImportantChat() {
        if ("important_chat".equals(tab)) { if (publicWorldPanel != null) publicWorldPanel.retryIfFailed(); return; }
        importantReturnTab = tab;
        tab = "important_chat";
        build();
    }
    private TextView iconButton(String glyph, String description, Runnable action) {
        TextView result = label(glyph, 21, INK); result.setGravity(Gravity.CENTER); result.setContentDescription(description);
        result.setBackground(round(MEDIA_SURFACE, 22)); result.setClickable(true); result.setFocusable(true);
        result.setOnClickListener(v -> action.run());
        return result;
    }
    private boolean handleInputBoxTouch(android.view.MotionEvent ev) {
        if (input == null || holdBanner == null) return false;
        int action = ev.getActionMasked();
        if (action == android.view.MotionEvent.ACTION_DOWN) {
            holdDownX = ev.getX();
            holdDownY = ev.getY();
            holdCancelPending = false;
            holdRecordingActive = false;
            uiHandler.removeCallbacks(holdStartTrigger);
            if (input.getText() == null || input.getText().toString().trim().isEmpty()) {
                uiHandler.postDelayed(holdStartTrigger, 280);
            }
            return false;
        } else if (action == android.view.MotionEvent.ACTION_MOVE) {
            if (!holdRecordingActive) {
                if (Math.abs(ev.getX() - holdDownX) > dp(16) || Math.abs(ev.getY() - holdDownY) > dp(16)) {
                    uiHandler.removeCallbacks(holdStartTrigger);
                }
                return false;
            }
            if (recorder != null) {
                boolean cancel = (ev.getY() - holdDownY) < -dp(46);
                if (cancel != holdCancelPending) {
                    holdCancelPending = cancel;
                    updateHoldBannerText();
                }
            }
            return true;
        } else if (action == android.view.MotionEvent.ACTION_UP || action == android.view.MotionEvent.ACTION_CANCEL) {
            uiHandler.removeCallbacks(holdStartTrigger);
            uiHandler.removeCallbacks(holdTimerTick);
            if (holdRecordingActive) {
                boolean wasCancelled = action == android.view.MotionEvent.ACTION_CANCEL || holdCancelPending || (ev.getY() - holdDownY) < -dp(46);
                long sessionId = activeHoldSessionId;
                resetHoldRecordingUi();
                if (recorder != null && sessionId != 0L) {
                    if (wasCancelled) cancelHoldRecording(sessionId);
                    else finishRecording(sessionId, false);
                }
                return true;
            }
            return false;
        }
        return false;
    }
    private void resetHoldRecordingUi() {
        holdRecordingActive = false;
        holdCancelPending = false;
        uiHandler.removeCallbacks(holdStartTrigger);
        uiHandler.removeCallbacks(holdTimerTick);
        if (holdBanner != null) holdBanner.setVisibility(View.GONE);
        if (input != null) input.setHint(input.hasFocus() ? "发消息" : "发消息或按住说话");
    }
    private void updateHoldBannerText() {
        if (holdBanner == null) return;
        if (holdCancelPending) {
            holdBanner.setText("↑  松开手指，取消发送");
            holdBanner.setTextColor(0xffffffff);
            holdBanner.setBackground(round(0xffe5484d, 16));
            return;
        }
        long elapsedMs = Math.max(0L, android.os.SystemClock.elapsedRealtime() - holdRecordingStartedAt);
        long remainingSec = Math.max(0L, (60_000L - elapsedMs + 999L) / 1000L);
        String msg = remainingSec <= 10
                ? ("●  还剩 " + remainingSec + " 秒 · 到时自动发送，上滑取消")
                : ("●  正在录音 " + (elapsedMs / 1000L) + "s · 松开发送，上滑取消");
        holdBanner.setText(msg);
        holdBanner.setTextColor(ON_GREEN);
        holdBanner.setBackground(round(GREEN, 16));
    }
    private void beginInputHoldVoice() {
        if (input == null || holdBanner == null) return;
        if (settings.endpoint().isEmpty()) { toast("请先在连接中保存地址"); return; }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 51);
            return;
        }
        android.view.inputmethod.InputMethodManager keyboard = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (keyboard != null) keyboard.hideSoftInputFromWindow(input.getWindowToken(), 0);
        closeComposerPanel();
        holdCancelPending = false;
        if (startHoldRecording()) {
            holdRecordingActive = true;
            holdRecordingStartedAt = android.os.SystemClock.elapsedRealtime();
            input.clearFocus();
            input.setHint("松开发送 · 上滑取消");
            updateHoldBannerText();
            holdBanner.setVisibility(View.VISIBLE);
            uiHandler.removeCallbacks(holdTimerTick);
            uiHandler.postDelayed(holdTimerTick, 250L);
        }
    }
    private void requestPhotoPermission() {
        String perm = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_EXTERNAL_STORAGE;
        if (checkSelfPermission(perm) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{perm}, 55);
        } else if (composerPanel != null) {
            composerPanel.refreshRecentPhotos();
        }
    }
    private void setComposerPanelMode(String mode) {
        if (composerPanel == null || input == null) return;
        android.view.inputmethod.InputMethodManager keyboard = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (CooComposerPanel.NONE.equals(mode)) {
            composerPanel.setMode(CooComposerPanel.NONE);
            return;
        }
        if (keyboard != null) keyboard.hideSoftInputFromWindow(input.getWindowToken(), 0);
        input.clearFocus();
        if (CooComposerPanel.MORE.equals(mode)) {
            String perm = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_EXTERNAL_STORAGE;
            if (checkSelfPermission(perm) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{perm}, 55);
            }
        } else if (CooComposerPanel.EMOJI.equals(mode)) {
            CooStickers.syncFromCoo(this, () -> runOnUiThread(() -> {
                if (!isDestroyed() && composerPanel != null) composerPanel.reloadStickers();
            }));
        }
        composerPanel.setMode(mode);
    }
    private void closeComposerPanel() {
        if (composerPanel != null) composerPanel.setMode(CooComposerPanel.NONE);
    }
    private void composerTool(String key) {
        switch (key) {
            case "image": closeComposerPanel(); chooseImage(); break;
            case "camera": closeComposerPanel(); takePhoto(); break;
            case "file": closeComposerPanel(); chooseFile(); break;
            case "appearance": tab = "appearance"; build(); break;
            default: break;
        }
    }
    private void insertAtCursor(String text) {
        if (input == null) return;
        int start = input.getSelectionStart(), end = input.getSelectionEnd();
        if (start < 0) start = input.length();
        if (end < 0) end = start;
        input.getText().replace(Math.min(start, end), Math.max(start, end), text);
    }
    private void backspaceAtCursor() {
        if (input == null) return;
        input.dispatchKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DEL));
        input.dispatchKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_DEL));
    }
    private void showGuide(int step) {
        String[][] lessons = {
                {"1. Coopanion 风格 World 卡片与插座", "打印安装包时已自动预装载桌宠、读屏、镜头、漂流瓶及电脑已有 World。每张卡片合并了「启用开关 + 内部设置 + 通知开关」，与电脑实时同步。", "worlds"},
                {"2. 模型与扩展商城", "在「模型」中选择当前 Coo 的服务商、模型和思考强度。扩展可在「扩展商城」管理。", "model"},
                {"3. 事件流控制台 & 日常 QQ 聊天框", "「控制台」保留了实时事件流推送并可直接输入命令与对话；完成本引导后，日常打开 App 将直接进入类 QQ 多媒体聊天框！", "events"}
        };
        int index = Math.max(0, Math.min(lessons.length - 1, step));
        tab = lessons[index][2];
        build();
        android.app.Dialog dialog = new android.app.Dialog(this);
        LinearLayout panel = column(); panel.setPadding(dp(24), dp(24), dp(24), dp(18)); panel.setBackground(round(DRAWER, 24));
        TextView counter = label("CooDock · Coopanion 窗口向导  " + (index + 1) + " / " + lessons.length, 12, GOLD); counter.setLetterSpacing(.04f); panel.addView(counter);
        TextView title = label(lessons[index][0], 21, INK); title.setTypeface(Typeface.DEFAULT, Typeface.BOLD); title.setPadding(0, dp(14), 0, dp(10)); panel.addView(title);
        TextView detail = label(lessons[index][1], 15, MUTED); detail.setLineSpacing(dp(4), 1.05f); panel.addView(detail);
        LinearLayout actions = row(); actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL); actions.setPadding(0, dp(20), 0, 0);
        actions.addView(button("直达聊天框", () -> { getSharedPreferences("guide_v1", MODE_PRIVATE).edit().putBoolean("complete", true).apply(); dialog.dismiss(); tab = "chat"; build(); }));
        Button next = button(index == lessons.length - 1 ? "进入聊天" : "下一步", () -> {
            dialog.dismiss();
            if (index == lessons.length - 1) { getSharedPreferences("guide_v1", MODE_PRIVATE).edit().putBoolean("complete", true).apply(); tab = "chat"; build(); }
            else showGuide(index + 1);
        });
        next.setTextColor(ON_GREEN); next.setTypeface(Typeface.DEFAULT, Typeface.BOLD); next.setBackground(round(GOLD, 16));
        actions.addView(next, new LinearLayout.LayoutParams(dp(116), dp(46))); panel.addView(actions);
        dialog.setContentView(panel); dialog.setCanceledOnTouchOutside(false); dialog.show();
        if (dialog.getWindow() != null) {
            dialog.getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
            dialog.getWindow().setLayout(Math.min(dp(348), getResources().getDisplayMetrics().widthPixels - dp(36)), -2);
        }
    }
    private void releaseHandbook() {
        if (handbook == null) return;
        if (handbook.getParent() instanceof ViewGroup) ((ViewGroup) handbook.getParent()).removeView(handbook);
        handbook.stopLoading(); handbook.destroy(); handbook = null;
    }
    private void openHandbook(String origin) {
        if (!"handbook".equals(tab)) handbookReturnTab = tab;
        switch (origin) {
            case "settings": handbookAnchor = "connection"; break;
            case "chat": handbookAnchor = "chat"; break;
            case "pet": handbookAnchor = "pet"; break;
            case "screen": handbookAnchor = "screen"; break;
            case "camera": handbookAnchor = "camera"; break;
            case "events": case "notifications": handbookAnchor = "events"; break;
            case "worlds": case "model": handbookAnchor = "worlds"; break;
            case "public_worlds": case "important_chat": handbookAnchor = "public-worlds"; break;
            case "bottle": handbookAnchor = "bottle"; break;
            case "appearance": handbookAnchor = "appearance"; break;
            case "diagnostics": handbookAnchor = "diagnostics"; break;
            default: handbookAnchor = "connection";
        }
        tab = "handbook"; build();
    }
    private void renderHandbook() {
        handbook = new android.webkit.WebView(this);
        handbook.setBackgroundColor(BG);
        android.webkit.WebSettings config = handbook.getSettings();
        config.setJavaScriptEnabled(false); config.setBlockNetworkLoads(true); config.setAllowFileAccess(true);
        config.setAllowFileAccessFromFileURLs(false); config.setAllowUniversalAccessFromFileURLs(false);
        handbook.setWebViewClient(new android.webkit.WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(android.webkit.WebView view, android.webkit.WebResourceRequest request) {
                return !request.getUrl().toString().startsWith("file:///android_asset/guide.html#");
            }
        });
        body.addView(handbook, new LinearLayout.LayoutParams(-1, -1));
        handbook.loadUrl("file:///android_asset/guide.html#" + handbookAnchor);
    }
    private void renderDiagnostics() {
        DiagnosticLog logger = settings.diagnostics();
        File[] files = logger.files();
        diagnosticSnapshot = null;
        TextView heading = label("把问题带给我们", 22, INK); heading.setTypeface(Typeface.DEFAULT, Typeface.BOLD); body.addView(heading);
        TextView help = label("选择记录并刷新预览，可以自行分享或提交；统计和自动故障反馈默认关闭。", 14, MUTED);
        help.setPadding(0, dp(8), 0, dp(12)); body.addView(help);
        body.addView(button("统计与故障反馈设置", this::configureTelemetry));
        if (files.length == 0) { body.addView(label("暂时没有可读取的日志，请检查手机存储。", 14, MUTED)); return; }
        String[] names = new String[files.length];
        for (int i = 0; i < files.length; i++) names[i] = files[i].getName();
        Spinner picker = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, names);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item); picker.setAdapter(adapter);
        picker.setContentDescription("选择日志记录"); body.addView(picker);
        LinearLayout actions = row();
        Runnable[] refreshSelected = new Runnable[1];
        Button refresh = button("刷新预览", () -> { if (refreshSelected[0] != null) refreshSelected[0].run(); });
        Button share = button("分享明文日志", this::shareDiagnostic); share.setEnabled(false);
        actions.addView(refresh, new LinearLayout.LayoutParams(0, dp(50), 1));
        actions.addView(share, new LinearLayout.LayoutParams(0, dp(50), 1)); body.addView(actions);
        Button upload = button("提交当前预览", this::uploadDiagnostic); upload.setEnabled(false); body.addView(upload);
        TextView notice = label("包含时间、版本、连接状态、错误码与媒体大小；不含聊天正文、媒体、文件名、地址或密钥。", 12, MUTED);
        notice.setPadding(0, dp(8), 0, dp(8)); body.addView(notice);
        ScrollView panel = new ScrollView(this); panel.setFillViewport(false);
        TextView preview = label("正在准备预览…", 12, INK); preview.setTypeface(Typeface.MONOSPACE); preview.setTextIsSelectable(true);
        preview.setPadding(dp(12), dp(12), dp(12), dp(12)); preview.setBackground(round(PANEL, 12)); panel.addView(preview);
        body.addView(panel, new LinearLayout.LayoutParams(-1, 0, 1));
        refreshSelected[0] = () -> {
            int position = picker.getSelectedItemPosition();
            if (position < 0 || position >= files.length) { diagnosticSnapshot = null; share.setEnabled(false); upload.setEnabled(false); return; }
            try {
                diagnosticSnapshot = logger.snapshot(files[position]); preview.setText(diagnosticSnapshot.text); share.setEnabled(true); upload.setEnabled(true);
            } catch (Exception failure) { diagnosticSnapshot = null; preview.setText("无法生成预览，请检查存储空间。"); share.setEnabled(false); upload.setEnabled(false); }
        };
        picker.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                refreshSelected[0].run();
            }
            @Override public void onNothingSelected(AdapterView<?> parent) { diagnosticSnapshot = null; share.setEnabled(false); upload.setEnabled(false); }
        });
    }
    private void configureTelemetry() {
        TelemetryReporter reporter = TelemetryReporter.get(this);
        LinearLayout content = column(); content.setPadding(dp(22), dp(8), dp(22), 0);
        TextView info = label("可选：向填写的服务器发送匿名安装标识、应用版本和启动时间，用于估算启动过的安装数；故障反馈只自动发送新发生的错误条目。两项均可随时关闭，不会补传历史日志。", 14, INK);
        content.addView(info);
        EditText endpoint = new EditText(this); endpoint.setSingleLine(true); endpoint.setText(reporter.endpoint());
        endpoint.setHint("反馈服务器 HTTPS 地址"); endpoint.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI); content.addView(endpoint);
        Switch usage = new Switch(this); usage.setText("允许匿名启动统计"); usage.setTextColor(INK); usage.setChecked(reporter.usageEnabled()); content.addView(usage);
        Switch failures = new Switch(this); failures.setText("允许自动提交新故障条目"); failures.setTextColor(INK); failures.setChecked(reporter.failuresEnabled()); content.addView(failures);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("统计与故障反馈")
                .setView(content).setNegativeButton("取消", null).setPositiveButton("同意并保存", null).create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            boolean wasEnabled = reporter.usageEnabled();
            try {
                reporter.configure(endpoint.getText().toString(), usage.isChecked(), failures.isChecked());
                if (!wasEnabled && usage.isChecked()) reporter.startup();
                dialog.dismiss(); toast("反馈设置已保存");
            } catch (Exception invalid) { endpoint.setError("请输入有效的 HTTPS 服务器地址"); }
        }));
        dialog.show();
    }
    private void uploadDiagnostic() {
        DiagnosticLog.Snapshot selected = diagnosticSnapshot;
        if (selected == null) { toast("请先刷新并查看日志"); return; }
        if (selected.text.getBytes(StandardCharsets.UTF_8).length > TelemetryReporter.MAX_LOG_BYTES) { toast("日志超过 256 KiB，未上传；可以继续使用明文分享。"); return; }
        new AlertDialog.Builder(this).setTitle("提交当前预览？")
                .setMessage("将把屏幕中预览的完整日志提交到反馈服务器，并附带匿名安装标识、应用版本与时间。")
                .setNegativeButton("取消", null).setPositiveButton("确认提交", (dialog, which) ->
                        TelemetryReporter.get(this).sendPreview(selected.text, (ok, message) -> toast(message))).show();
    }
    private void shareDiagnostic() {
        DiagnosticLog.Snapshot selected = diagnosticSnapshot;
        if (selected == null) { toast("请先刷新并查看日志"); return; }
        android.net.Uri uri = new android.net.Uri.Builder().scheme("content").authority(getPackageName() + ".diagnostics")
                .appendPath(selected.file.getName()).build();
        Intent intent = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(ClipData.newRawUri("诊断日志", uri));
        try { startActivity(Intent.createChooser(intent, "分享诊断日志")); }
        catch (Exception failure) { toast("没有可用的分享应用"); }
    }
    private void renderPet() {
        Settings settings=this.settings.managementSettings();
        ScrollView scroller = new ScrollView(this); LinearLayout page = column(); scroller.addView(page); body.addView(scroller);
        page.addView(label("随身桌宠", 23, INK));
        petHint = label("桌宠状态：" + PetOverlayService.status(), 14, MUTED); page.addView(petHint);
        uiHandler.removeCallbacks(petStatusUpdate); uiHandler.post(petStatusUpdate);
        page.addView(button("查看桌宠诊断日志", () -> { tab = "diagnostics"; build(); }));
        page.addView(button("重新加载桌宠", () -> {
            if (!android.provider.Settings.canDrawOverlays(this)) { startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, android.net.Uri.parse("package:" + getPackageName()))); return; }
            try { startForegroundService(new Intent(this, PetOverlayService.class).setAction(PetOverlayService.RETRY)); }
            catch (Exception error) { toast("无法重试，请查看桌宠诊断日志"); }
        }));
        page.addView(button("角色与装扮 · 与 Coo 同步", () -> startActivity(new Intent(this, PetWardrobeActivity.class))));
        TextView description = label("使用当前 Coo 桌宠的角色和动画，在手机本地运行；离开奶coo 后，小人仍可浮在其他应用上。首次需要连接电脑取得角色资源。", 15, MUTED);
        description.setPadding(0, dp(12), 0, dp(16)); page.addView(description);
        page.addView(label("Coo 的全局事件会同步到手机事件页。已经记录的桌宠发言会显示在小人旁；其他 World 的事件会保留来源，不会自动作为你的输入。", 14, MUTED));
        TextView mirrorHint = label("桌面动作同步：正在查询当前通道", 13, MUTED); page.addView(mirrorHint);
        if (settings.endpoint().isEmpty()) mirrorHint.setText("桌面动作同步：请先连接 Coo");
        else {
            Settings.Connection connection = settings.connection();
            new Thread(() -> {
                String status;
                try {
                    java.net.HttpURLConnection request = CooHttp.open(connection, "/v1/health");
                    try {
                        request.setConnectTimeout(5000); request.setReadTimeout(5000);
                        request.setRequestProperty("Authorization", "Bearer " + connection.token());
                        if (request.getResponseCode() / 100 != 2) throw new java.io.IOException("health unavailable");
                        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                        try (InputStream in = request.getInputStream()) {
                            byte[] buffer = new byte[4096]; int n;
                            while ((n = in.read(buffer)) != -1 && bytes.size() < 65536) bytes.write(buffer, 0, n);
                        }
                        JSONObject health = new JSONObject(bytes.toString(StandardCharsets.UTF_8.name()));
                        status = !health.has("pet_state_mirror") ? "桌面动作同步：当前通道未报告此能力"
                                : health.optBoolean("pet_state_mirror") ? "桌面动作同步：当前通道报告可用，实际效果以运行情况为准"
                                : "桌面动作同步：当前通道暂不支持；手机小人可独立运行";
                    } finally { request.disconnect(); }
                } catch (Exception error) { status = "桌面动作同步：暂时无法查询当前通道"; }
                String result = status;
                runOnUiThread(() -> { if (mirrorHint.isAttachedToWindow()) mirrorHint.setText(result); });
            }, "coo-pet-capability").start();
        }
        Switch autoPet = new Switch(this); autoPet.setText("打开奶coo时自动显示小人"); autoPet.setTextColor(INK);
        autoPet.setChecked(settings.petAutoStart());
        autoPet.setOnCheckedChangeListener((button, checked) -> {
            settings.petAutoStart(checked);
            if (checked) startPetOnOpen();
        });
        page.addView(autoPet);
        page.addView(label("默认开启；需要先连接 Coo 并允许悬浮窗。不想自动显示可关闭此开关。", 13, MUTED));
        page.addView(button("开启悬浮小人", () -> {
            if (settings.endpoint().isEmpty()) { toast("请先连接自己的 Coo"); return; }
            if (!android.provider.Settings.canDrawOverlays(this)) {
                toast("请允许奶coo显示在其他应用上，然后回来再点一次");
                startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, android.net.Uri.parse("package:" + getPackageName()))); return;
            }
            requestNotificationsIfNeeded();
            try {
                boolean backgroundStarted = runtime.setBackgroundEnabled(true);
                startForegroundService(new Intent(this, PetOverlayService.class));
                toast(backgroundStarted ? "正在启动小人" : "正在启动小人；后台同步被系统限制，请检查后台设置");
            }
            catch (Exception error) { toast("小人暂时无法启动，请检查系统权限"); }
        }));
        page.addView(button("关闭悬浮小人", () -> { stopService(new Intent(this, PetOverlayService.class)); toast("已关闭悬浮小人"); }));
        page.addView(button("添加随小人变化的桌面入口", () -> {
            if (!PetHomeShortcut.isSupported(this)) { toast("当前桌面不支持添加快捷入口"); return; }
            try { if (!PetHomeShortcut.requestPin(this, PetHeadIcon.current(this))) toast("暂时无法添加桌面入口"); }
            catch (Exception error) { toast("暂时无法添加桌面入口"); }
        }));
        page.addView(label("桌面会询问是否添加快捷入口；换装后图像随手机小人同步。原应用图标仍保留。", 13, MUTED));
        page.addView(button("看屏幕 · 开关与频率", () -> { tab = "screen"; build(); }));
        Switch doublePeek = new Switch(this); doublePeek.setText("双击小人，看一眼当前屏幕"); doublePeek.setTextColor(INK);
        ScreenReadingSettings screen = new ScreenReadingSettings(this); doublePeek.setChecked(screen.peekOnDoubleTap());
        doublePeek.setOnCheckedChangeListener((v, checked) -> screen.peekOnDoubleTap(checked)); page.addView(doublePeek);
        page.addView(label("单击小人显示对话和语音按钮，点击按钮才会打开。双击后停顿 0.7 秒看一眼，继续戳小人会取消这次看屏；未开启持续读屏时系统会询问屏幕共享权限。", 13, MUTED));
        page.addView(label("小人可以在整块屏幕活动；点按或拖动小人互动。可在这里或通知栏关闭。部分系统安全页面会暂时隐藏悬浮窗。", 13, MUTED));
        TextView appearanceTitle = label("手机上的透明度", 20, INK); appearanceTitle.setPadding(0, dp(20), 0, dp(6)); page.addView(appearanceTitle);
        page.addView(label("只改变这台手机；电脑上的形象和位置不会跟着变化。为保持下方应用可点击，系统可能额外降低悬浮层的不透明度。", 13, MUTED));
        PetAppearance appearance = new PetAppearance(this);
        appearanceSlider(page, appearance, PetAppearance.PET, "小人");
        appearanceSlider(page, appearance, PetAppearance.BUBBLE, "对话气泡");
        appearanceSlider(page, appearance, PetAppearance.CONTROLS, "悬浮按钮与菜单");
        page.addView(button("恢复默认透明度", () -> {
            appearance.set(PetAppearance.PET, 100); appearance.set(PetAppearance.BUBBLE, 100); appearance.set(PetAppearance.CONTROLS, 100); build();
        }));
    }
    /** 保存新连接后让正在显示的小人重读连接；旧实例会一直握着旧地址/旧密钥，角色资源就取不到。 */
    private void restartRunningPet() {
        try {
            if (!PetOverlayService.isRunning()) return;
            stopService(new Intent(this, PetOverlayService.class));
            startForegroundService(new Intent(this, PetOverlayService.class));
        } catch (Exception ignored) { }
    }
    private void startPetOnOpen() {
        if (!settings.petAutoStart() || settings.endpoint().isEmpty() || !android.provider.Settings.canDrawOverlays(this)) return;
        try { startForegroundService(new Intent(this, PetOverlayService.class)); }
        catch (RuntimeException unavailable) { /* The manual entry remains available if the system blocks startup. */ }
    }
    private void appearanceSlider(LinearLayout page, PetAppearance appearance, String key, String title) {
        LinearLayout group = column(); group.setPadding(dp(12), dp(10), dp(12), dp(4)); group.setBackground(round(PANEL, 14));
        TextView value = label(title + "  ·  " + appearance.get(key) + "%", 15, INK); group.addView(value);
        SeekBar bar = new SeekBar(this); bar.setMax(80); bar.setProgress(appearance.get(key) - 20);
        bar.setContentDescription(title + "透明度，最低百分之二十");
        bar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar seek, int progress, boolean fromUser) {
                if (fromUser) { int percent = progress + 20; appearance.set(key, percent); value.setText(title + "  ·  " + percent + "%"); }
            }
            @Override public void onStartTrackingTouch(SeekBar seek) {}
            @Override public void onStopTrackingTouch(SeekBar seek) {}
        });
        group.addView(bar); LinearLayout.LayoutParams margin = new LinearLayout.LayoutParams(-1, -2); margin.setMargins(0, dp(8), 0, 0); page.addView(group, margin);
    }
    private void renderNotifications() {
        Settings settings=this.settings.managementSettings();
        ScrollView scroller = new ScrollView(this); LinearLayout page = column(); scroller.addView(page); body.addView(scroller);
        TextView title = label("让提示按你的方式到来", 23, INK); title.setTypeface(Typeface.DEFAULT, Typeface.BOLD); page.addView(title);
        TextView intro = label("桌宠发言和 World 明确发出的提示会同步过来。其他事件仍保留在时间线，不会因此自动唤醒对话。", 14, MUTED);
        intro.setPadding(0, dp(10), 0, dp(16)); page.addView(intro);
        page.addView(button("新来源的默认规则  ›", () -> showWorldRule("")));
        page.addView(label("默认允许气泡和通知栏；横幅、锁屏正文由你按来源开启。新 World 先沿用默认规则。", 13, MUTED));
        LinearLayout actions = row();
        actions.addView(button("试一条提示", () -> {
            WorldNotifications notices = new WorldNotifications(this);
            if (!notices.canNotify()) { requestNotificationsIfNeeded(); toast("请先允许系统通知，再试一次"); return; }
            runtime.demoHint(); notices.demo(); toast("已发送使用提示；若开启了小人，也会显示气泡");
        }), new LinearLayout.LayoutParams(0, dp(52), 1));
        actions.addView(button("系统通知设置", () -> openSystem(new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName()))), new LinearLayout.LayoutParams(0, dp(52), 1));
        page.addView(actions);
        TextView hint = label("横幅和锁屏显示也受手机系统的通知权限、免打扰及锁屏设置影响。横幅属于系统通知，因此会同时进入通知栏。", 13, MUTED);
        hint.setPadding(0, dp(8), 0, dp(16)); page.addView(hint);
        TextView sourcesTitle = label("逐个来源设置", 18, GOLD); sourcesTitle.setPadding(0, dp(8), 0, dp(4)); page.addView(sourcesTitle);
        WorldAlertSettings rules = new WorldAlertSettings(this);
        java.util.TreeSet<String> sources = new java.util.TreeSet<>(store.cooSources(settings.endpoint()));
        Map<String, String> known = settings.knownWorlds(); sources.addAll(known.keySet());
        sources.addAll(rules.customSources()); sources.add("desktop-pet");
        for (String source : sources) {
            String friendly = known.get(source);
            String caption = source.equals("desktop-pet") ? "桌宠提示  ·  desktop-pet" : friendly == null || friendly.equals(source) ? source : friendly + "  ·  " + source;
            page.addView(button(caption + "  ›", () -> showWorldRule(source)));
        }
        page.addView(label("来源在同步事件后出现；也可以先添加 World 的来源标识。桌宠发言未携带原始 World 身份时按桌宠提示处理。", 13, MUTED));
        page.addView(button("添加 World 来源", () -> {
            EditText field = new EditText(this); field.setSingleLine(true); field.setHint("例如 weather 或 desktop-pet");
            new AlertDialog.Builder(this).setTitle("添加 World 来源").setView(field).setNegativeButton("取消", null)
                    .setPositiveButton("添加", (dialog, which) -> {
                        String source = field.getText().toString().trim();
                        if (!source.isEmpty()) { rules.addSource(source); showWorldRule(source); }
                    }).show();
        }));
    }
    private void showNotificationIntroductionOnce() {
        if (!resumed || getSharedPreferences("world_hint_intro_v1", MODE_PRIVATE).getBoolean("shown", false)) return;
        WorldNotifications notices = new WorldNotifications(this);
        if (!notices.canNotify()) return;
        getSharedPreferences("world_hint_intro_v1", MODE_PRIVATE).edit().putBoolean("shown", true).apply();
        runtime.demoHint(); notices.demo();
    }
    private void showWorldRule(String source) {
        WorldAlertSettings rules = new WorldAlertSettings(this);
        LinearLayout panel = column(); panel.setPadding(dp(22), dp(8), dp(22), dp(8));
        String[] keys = {WorldAlertSettings.ENABLED, WorldAlertSettings.BUBBLE, WorldAlertSettings.SHADE, WorldAlertSettings.BANNER, WorldAlertSettings.LOCK, WorldAlertSettings.ALL_EVENTS};
        String[] labels = {"允许这个来源打扰", "显示在小人气泡", "显示在通知栏", "重要：尝试横幅提醒", "锁屏显示提示正文", "也提醒普通文字事件"};
        Switch[] switches = new Switch[keys.length];
        for (int i = 0; i < keys.length; i++) {
            Switch toggle = new Switch(this); toggle.setText(labels[i]); toggle.setPadding(0, dp(10), 0, dp(10));
            toggle.setChecked(rules.get(source, keys[i])); switches[i] = toggle; panel.addView(toggle);
        }
        if (CooMobileSource.matches(source)) { switches[5].setChecked(false); switches[5].setEnabled(false); }
        TextView note = new TextView(this); note.setText("横幅会同时出现在通知栏。普通事件可能很多，建议只在需要时打开。系统仍可限制横幅与锁屏内容。"); note.setPadding(0, dp(8), 0, 0); panel.addView(note);
        switches[3].setOnCheckedChangeListener((v, checked) -> { if (checked) switches[2].setChecked(true); });
        switches[2].setOnCheckedChangeListener((v, checked) -> { if (!checked) switches[3].setChecked(false); });
        AlertDialog.Builder dialog = new AlertDialog.Builder(this).setTitle(source.isEmpty() ? "新来源默认规则" : source)
                .setView(panel).setNegativeButton("取消", null).setPositiveButton("保存", (d, which) -> {
                    for (int i = 0; i < keys.length; i++) rules.set(source, keys[i], switches[i].isChecked());
                    build();
                });
        if (!source.isEmpty()) dialog.setNeutralButton("跟随默认", (d, which) -> { rules.reset(source); build(); });
        dialog.show();
    }
    private static String cameraQualityName(String value) {
        return "low".equals(value) ? "省流" : "high".equals(value) ? "清晰" : "均衡";
    }
    private void cameraPatch(String name, Object value) {
        try {
            JSONObject patch = new JSONObject().put(name, value);
            new CameraSettings(this).apply(patch);
            if (CameraCaptureService.active()) startService(new Intent(this, CameraCaptureService.class)
                    .setAction(CameraCaptureService.CONTROL).putExtra(CameraCaptureService.PATCH, patch.toString()));
            uiHandler.removeCallbacks(cameraStatusUpdate); uiHandler.post(cameraStatusUpdate);
        } catch (Exception error) { toast("设置未能同步，请重试"); }
    }
    private void startCameraObservation() {
        if (settings.endpoint().isEmpty()) { toast("请先连接自己的 Coo"); return; }
        if (CameraCaptureService.active()) { toast("摄像头已经开启"); return; }
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, 54); return;
        }
        try {
            startForegroundService(new Intent(this, CameraCaptureService.class).setAction(CameraCaptureService.START));
            toast("正在连接摄像头通道");
        } catch (RuntimeException error) { toast("系统未能启动摄像头"); }
    }
    private void renderCamera() {
        Settings settings=this.settings.managementSettings();
        CameraSettings config = new CameraSettings(this);
        ScrollView scroller = new ScrollView(this); LinearLayout page = column(); scroller.addView(page); body.addView(scroller);
        page.addView(label("摄像头观察", 23, INK));
        if(settings.worldCapture())page.addView(label("当前由 World 按需取帧；下方采样频率和主动观察只用于旧观察通道。",13,MUTED));
        TextView intro = label("由你开启后，Coo 可以按需看前摄或后摄的抽帧。你可以切回聊天；通知栏可随时停止。此版本使用图片抽帧和现有语音消息，并非连续的视频通话。", 14, MUTED);
        intro.setPadding(0, dp(8), 0, dp(12)); page.addView(intro);
        cameraPreview = new ImageView(this); cameraPreview.setScaleType(ImageView.ScaleType.FIT_CENTER);
        cameraPreview.setBackground(round(PANEL, 16)); cameraPreview.setContentDescription("摄像头本机预览");
        page.addView(cameraPreview, new LinearLayout.LayoutParams(-1, dp(230)));
        cameraHint = label("摄像头：" + CameraCaptureService.status(), 14, GREEN);
        cameraHint.setPadding(0, dp(8), 0, dp(10)); page.addView(cameraHint);
        LinearLayout controls = row();
        controls.addView(button("开启", this::startCameraObservation), new LinearLayout.LayoutParams(0, dp(52), 1));
        controls.addView(button("停止", () -> { stopService(new Intent(this, CameraCaptureService.class)); toast("已停止摄像头"); }), new LinearLayout.LayoutParams(0, dp(52), 1));
        controls.addView(button("切换前后摄", () -> {
            CameraSettings current = new CameraSettings(this); current.facing("front".equals(current.facing()) ? "back" : "front");
            if (CameraCaptureService.active()) startService(new Intent(this, CameraCaptureService.class).setAction(CameraCaptureService.SWITCH));
            uiHandler.removeCallbacks(cameraStatusUpdate); uiHandler.post(cameraStatusUpdate);
        }), new LinearLayout.LayoutParams(0, dp(52), 1));
        page.addView(controls);
        page.addView(button("回到对话", () -> { tab = "chat"; build(); }));
        cameraQualityHint = label("清晰度上限：" + cameraQualityName(config.quality()), 16, INK);
        cameraQualityHint.setPadding(0, dp(16), 0, dp(4)); page.addView(cameraQualityHint);
        LinearLayout qualities = row();
        qualities.addView(button("省流", () -> cameraPatch("quality", "low")), new LinearLayout.LayoutParams(0, dp(48), 1));
        qualities.addView(button("均衡", () -> cameraPatch("quality", "balanced")), new LinearLayout.LayoutParams(0, dp(48), 1));
        qualities.addView(button("清晰", () -> cameraPatch("quality", "high")), new LinearLayout.LayoutParams(0, dp(48), 1));
        page.addView(qualities);
        cameraIntervalHint = label("基础间隔：" + config.seconds() + " 秒", 16, INK);
        cameraIntervalHint.setPadding(0, dp(12), 0, 0); page.addView(cameraIntervalHint);
        cameraInterval = new SeekBar(this); cameraInterval.setMax(118); cameraInterval.setProgress(config.seconds() - 2); page.addView(cameraInterval);
        cameraInterval.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) { if (fromUser) cameraIntervalHint.setText("基础间隔：" + (progress + 2) + " 秒"); }
            @Override public void onStartTrackingTouch(SeekBar bar) { }
            @Override public void onStopTrackingTouch(SeekBar bar) { cameraPatch("interval_sec", bar.getProgress() + 2); }
        });
        cameraAdaptive = new Switch(this); cameraAdaptive.setText("根据画面变化自动调节"); cameraAdaptive.setTextColor(INK);
        cameraAdaptive.setPadding(0, dp(14), 0, dp(12)); cameraAdaptive.setChecked(config.adaptive()); page.addView(cameraAdaptive);
        cameraAdaptive.setOnCheckedChangeListener((v, checked) -> { if (!updatingCameraUi) cameraPatch("adaptive", checked); });
        cameraProactive = new Switch(this); cameraProactive.setText("主动观察并回复（会调用模型）"); cameraProactive.setTextColor(INK);
        cameraProactive.setPadding(0, dp(10), 0, dp(12)); cameraProactive.setChecked(config.proactive()); page.addView(cameraProactive);
        cameraProactive.setOnCheckedChangeListener((v, checked) -> { if (!updatingCameraUi) cameraPatch("proactive", checked); });
        TextView note = label("默认按需查看，不会每帧唤醒 Coo。开启主动观察后最快约每 15 秒触发一次；自适应模式下稳定画面只更新画面，不重复唤醒。Coo 也能调整清晰度和间隔，不能自行开启摄像头或主动观察。实际图像 token 和速度取决于模型。", 13, MUTED);
        note.setPadding(0, dp(6), 0, dp(24)); page.addView(note);
        if (resumed) { uiHandler.removeCallbacks(cameraStatusUpdate); uiHandler.post(cameraStatusUpdate); }
    }
    private void renderScreenReading() {
        Settings settings=this.settings.managementSettings();
        ScreenReadingSettings config = new ScreenReadingSettings(this);
        ScrollView scroller = new ScrollView(this); LinearLayout page = column(); scroller.addView(page); body.addView(scroller);
        page.addView(label("屏幕感知", 23, INK));
        if(settings.worldCapture() && !settings.connection().publicRelay)page.addView(label("当前由 World 决定取帧时机；频率与主动观察选项只用于旧观察通道。双击看一眼仍可单次使用。",13,MUTED));
        if(settings.connection().publicRelay)page.addView(label("当前使用公网中转，屏幕按本页设定的频率发送；摄像头仍使用原有通道设置。",13,MUTED));
        TextView intro = label("你开启后，手机会请求系统屏幕共享权限，并通过通知栏持续显示。画面会发送给已连接的 Coo，可能包含屏幕上的个人信息。可随时停止。", 14, MUTED);
        intro.setPadding(0, dp(10), 0, dp(14)); page.addView(intro);
        screenHint = label("手机读屏：" + ScreenCaptureService.status(), 14, GREEN); page.addView(screenHint);
        LinearLayout screenActions = row();
        screenActions.addView(button("开启手机读屏", () -> {
            if (settings.endpoint().isEmpty()) { toast("请先连接自己的 Coo"); return; }
            if (ScreenCaptureService.active()) { toast("手机读屏已开启"); return; }
            requestNotificationsIfNeeded();
            android.media.projection.MediaProjectionManager manager = (android.media.projection.MediaProjectionManager)getSystemService(MEDIA_PROJECTION_SERVICE);
            startActivityForResult(manager.createScreenCaptureIntent(), 107);
        }), new LinearLayout.LayoutParams(0, dp(54), 1));
        screenActions.addView(button("停止手机读屏", () -> { stopService(new Intent(this, ScreenCaptureService.class)); toast("已停止手机读屏"); }), new LinearLayout.LayoutParams(0, dp(54), 1));
        page.addView(screenActions);
        Switch doublePeek = new Switch(this); doublePeek.setText("允许双击小人看一眼"); doublePeek.setTextColor(INK); doublePeek.setChecked(config.peekOnDoubleTap());
        doublePeek.setOnCheckedChangeListener((v, checked) -> config.peekOnDoubleTap(checked)); page.addView(doublePeek);
        page.addView(label("单次看一眼会把一张画面交给已连接的 Coo；没有持续授权时，需先确认系统弹窗。", 13, MUTED));
        page.addView(label("读取间隔", 16, INK));
        LinearLayout wheels = row();
        NumberPicker hours = new NumberPicker(this), minutes = new NumberPicker(this), seconds = new NumberPicker(this);
        NumberPicker[] controls = {hours, minutes, seconds}; String[] captions = {"时", "分", "秒"}; int[] maxima = {23, 59, 59};
        int value = config.seconds(); int[] initial = {value / 3600, value / 60 % 60, value % 60};
        for (int i = 0; i < controls.length; i++) {
            NumberPicker picker = controls[i]; picker.setMinValue(0); picker.setMaxValue(maxima[i]); picker.setValue(initial[i]); picker.setWrapSelectorWheel(true);
            LinearLayout part = column(); part.setGravity(Gravity.CENTER); TextView caption = label(captions[i], 14, MUTED); caption.setGravity(Gravity.CENTER);
            part.addView(caption); part.addView(picker, new LinearLayout.LayoutParams(-1, dp(120)));
            wheels.addView(part, new LinearLayout.LayoutParams(0, -2, 1));
        }
        NumberPicker.OnValueChangeListener changed = (picker, oldValue, newValue) -> {
            int total = hours.getValue() * 3600 + minutes.getValue() * 60 + seconds.getValue();
            if (total == 0) { seconds.setValue(1); total = 1; }
            config.seconds(total);
        };
        for (NumberPicker picker : controls) picker.setOnValueChangedListener(changed);
        page.addView(wheels);
        Switch adaptive = new Switch(this); adaptive.setText("根据交互和画面变化自动调整"); adaptive.setTextColor(INK); adaptive.setChecked(config.adaptive());
        adaptive.setOnCheckedChangeListener((v, checked) -> config.adaptive(checked)); page.addView(adaptive);
        page.addView(label("自动模式以所选间隔为基准：画面变化快或刚操作过时更快，静止时更慢。仅在采样时比较画面，不需要额外模型调用。", 13, MUTED));
        Switch proactive = new Switch(this); proactive.setText("让 Coo 主动查看每次更新"); proactive.setTextColor(INK); proactive.setChecked(config.proactive());
        proactive.setOnCheckedChangeListener((v, checked) -> config.proactive(checked)); page.addView(proactive);
        page.addView(label("关闭时只保留最新画面，供 Coo 在需要时调用；开启会把画面送入对话并可能产生持续的 API 费用。当前模型须支持图片。", 13, MUTED));
        page.addView(button("允许按触摸调整频率（可选）", () -> startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS))));
        page.addView(label("触摸节奏服务只记录点击和滚动发生的时间，不读取界面文字。系统或游戏未报告的触摸无法识别；未开启时仍可按画面变化调整。", 13, MUTED));
        TextView desktopTitle = label("电脑屏幕感知", 20, INK); desktopTitle.setPadding(0, dp(24), 0, dp(6)); page.addView(desktopTitle);
        page.addView(label("电脑读屏是否可用由当前连接的通道决定；手机屏幕分享在上方单独设置。", 13, MUTED));
        desktopScreenHint = label("电脑读屏：正在查询", 14, GREEN); page.addView(desktopScreenHint);
        LinearLayout desktopWheels = row();
        NumberPicker dh = new NumberPicker(this), dm = new NumberPicker(this), ds = new NumberPicker(this);
        NumberPicker[] dcontrols = {dh, dm, ds}; int dv = config.desktopSeconds(); int[] dinitial = {dv / 3600, dv / 60 % 60, dv % 60};
        for (int i = 0; i < dcontrols.length; i++) {
            NumberPicker picker = dcontrols[i]; picker.setMinValue(0); picker.setMaxValue(maxima[i]); picker.setValue(dinitial[i]); picker.setWrapSelectorWheel(true);
            LinearLayout part = column(); part.setGravity(Gravity.CENTER); TextView caption = label(captions[i], 14, MUTED); caption.setGravity(Gravity.CENTER);
            part.addView(caption); part.addView(picker, new LinearLayout.LayoutParams(-1, dp(120))); desktopWheels.addView(part, new LinearLayout.LayoutParams(0, -2, 1));
        }
        NumberPicker.OnValueChangeListener desktopChanged = (picker, oldValue, newValue) -> {
            int total = dh.getValue() * 3600 + dm.getValue() * 60 + ds.getValue();
            if (total == 0) { ds.setValue(1); total = 1; }
            config.desktopSeconds(total);
        };
        for (NumberPicker picker : dcontrols) picker.setOnValueChangedListener(desktopChanged);
        page.addView(desktopWheels);
        Switch desktopAdaptive = new Switch(this); desktopAdaptive.setText("根据画面与鼠标移动自动调整"); desktopAdaptive.setTextColor(INK); desktopAdaptive.setChecked(config.desktopAdaptive());
        desktopAdaptive.setOnCheckedChangeListener((v, checked) -> config.desktopAdaptive(checked)); page.addView(desktopAdaptive);
        Switch desktopProactive = new Switch(this); desktopProactive.setText("让 Coo 主动查看电脑画面"); desktopProactive.setTextColor(INK); desktopProactive.setChecked(config.desktopProactive());
        desktopProactive.setOnCheckedChangeListener((v, checked) -> config.desktopProactive(checked)); page.addView(desktopProactive);
        page.addView(label("自动查看可能持续调用 API；鼠标点击但画面和指针都不变时，无法单独识别。修改设置后请再次点击开启以应用。", 13, MUTED));
        page.addView(button("开启或更新电脑读屏", () -> {
            try { desktopScreenRequest(new JSONObject().put("enabled", true).put("seconds", config.desktopSeconds()).put("adaptive", config.desktopAdaptive()).put("proactive", config.desktopProactive())); }
            catch (Exception error) { toast("无法准备电脑读屏设置"); }
        }));
        page.addView(button("停止电脑读屏", () -> { try { desktopScreenRequest(new JSONObject().put("enabled", false)); } catch (Exception ignored) { } }));
        page.addView(button("返回桌宠", () -> { tab = "pet"; build(); }));
        desktopScreenRequest(null, state -> {
            if (!state.optBoolean("running")) return;
            int interval = Math.max(1, Math.min(86399, state.optInt("seconds", config.desktopSeconds())));
            dh.setValue(interval / 3600); dm.setValue(interval / 60 % 60); ds.setValue(interval % 60);
            boolean isAdaptive = state.optBoolean("adaptive", config.desktopAdaptive());
            boolean isProactive = state.optBoolean("proactive", config.desktopProactive());
            desktopAdaptive.setChecked(isAdaptive); desktopProactive.setChecked(isProactive);
            config.desktopSeconds(interval); config.desktopAdaptive(isAdaptive); config.desktopProactive(isProactive);
        });
        if (resumed) { uiHandler.removeCallbacks(screenStatusUpdate); uiHandler.post(screenStatusUpdate); }
    }
    private void desktopScreenRequest(JSONObject payload) {
        desktopScreenRequest(payload, null);
    }
    private void desktopScreenRequest(JSONObject payload, java.util.function.Consumer<JSONObject> onSuccess) {
        Settings settings=this.settings.managementSettings();
        final TextView target = desktopScreenHint;
        if (target == null) return;
        if (settings.endpoint().isEmpty()) { target.setText("电脑读屏：请先连接 Coo"); return; }
        Settings.Connection connection = settings.connection();
        new Thread(() -> {
            String result; JSONObject resultState = null;
            try {
                java.net.HttpURLConnection request = CooHttp.open(connection, "/v1/desktop-screen");
                try {
                    request.setInstanceFollowRedirects(false); request.setConnectTimeout(5000); request.setReadTimeout(15000);
                    request.setRequestProperty("Authorization", "Bearer " + connection.token());
                    if (payload != null) {
                        request.setRequestMethod("POST"); request.setRequestProperty("Content-Type", "application/json"); request.setDoOutput(true);
                        try (OutputStream output = request.getOutputStream()) { output.write(payload.toString().getBytes(StandardCharsets.UTF_8)); }
                    }
                    boolean ok = request.getResponseCode() / 100 == 2;
                    InputStream stream = ok ? request.getInputStream() : request.getErrorStream();
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    if (stream != null) try (InputStream in = stream) { byte[] buffer = new byte[4096]; int n; while ((n = in.read(buffer)) != -1 && bytes.size() < 65536) bytes.write(buffer, 0, n); }
                    JSONObject response = new JSONObject(bytes.toString(StandardCharsets.UTF_8.name()));
                    if (ok) resultState = response;
                    if (!ok) result = "电脑读屏：" + response.optString("error", "暂不可用");
                    else if (!response.optBoolean("available", true)) result = "电脑读屏：" + response.optString("error", "当前通道不提供");
                    else if (response.optBoolean("running")) result = "电脑读屏：已开启" + (response.isNull("error") ? "" : " · " + response.optString("error"));
                    else result = "电脑读屏：未开启";
                } finally { request.disconnect(); }
            } catch (Exception error) { result = "电脑读屏：无法连接，请检查 Coo 和通道版本"; }
            String update = result;
            JSONObject state = resultState;
            runOnUiThread(() -> {
                if (desktopScreenHint != target) return;
                target.setText(update);
                if (state != null && onSuccess != null) onSuccess.accept(state);
            });
        }, "coo-desktop-screen-settings").start();
    }
    private void renderTranscript(boolean forceBottom) {
        if ("chat".equals(tab)) {
            renderConversation(forceBottom);
            return;
        }
        if (!"events".equals(tab) || consoleScreen == null) return;
        Settings settings=this.settings.managementSettings();
        List<JSONObject> cooEvents = store.cooEvents(settings.endpoint(), 0, eventLimit, true);
        List<JSONObject> events = store.events(settings.endpoint(), eventLimit);
        List<LocalStore.Entry> messages = store.messages(settings.endpoint(), eventLimit);
        List<JSONObject> touches = store.recentPetTouches(settings.endpoint(), eventLimit);
        List<TimelineProjection.Item> timeline = TimelineProjection.merge(cooEvents, events, messages, touches, settings.deviceId(), store.currentCooServer(settings.endpoint()));
        int shown = Math.min(eventLimit, timeline.size());
        boolean hasMore = timeline.size() > shown || cooEvents.size() == eventLimit || events.size() == eventLimit || messages.size() == eventLimit || touches.size() == eventLimit;
        List<ConsoleRowItem> rows = new ArrayList<>(shown);
        int ord = 1;
        for (int i = shown - 1; i >= 0; i--) {
            TimelineProjection.Item item = timeline.get(i);
            String rawJson;
            try { rawJson = item.original != null ? item.original.toString(2) : "{}"; }
            catch (Exception ignored) { rawJson = item.original != null ? item.original.toString() : "{}"; }
            int displayOrd = item.original != null ? item.original.optInt("cursor", item.original.optInt("seq", ord)) : ord;
            ord++;
            rows.add(new ConsoleRowItem(
                    item.key,
                    displayOrd,
                    item.source,
                    item.kind,
                    time(item.time),
                    item.text,
                    item.state,
                    rawJson));
        }
        consoleScreen.submit(rows, hasMore, connectionStatus, forceBottom);
    }
    private String mediaKey(LocalStore.Entry message) {
        return settings.endpoint() + "\n" + settings.deviceId() + "\n" + message.id;
    }
    private void renderConversation(boolean forceBottom) {
        boolean shouldScrollBottom = forceBottom || pendingScrollToBottom;
        if (conversation == null) {
            if (forceBottom) pendingScrollToBottom = true;
            return;
        }
        pendingScrollToBottom = false;
        List<LocalStore.Entry> messages = store.messages(settings.endpoint(), historyLimit);
        List<CooChatRow> rows = new ArrayList<>();
        conversationMessages.clear();
        for (LocalStore.Entry message : messages) {
            conversationMessages.put(message.id, message);
            boolean user = "user".equals(message.role);
            boolean media = message.source != null && message.source.startsWith("coo-media:");
            String key = mediaKey(message);
            String title = (user ? "我" : "Coo") + " · " + time(message.createdAt) + (user ? " · " + stateName(message.state) : "");
            rows.add(new CooChatRow(message.id, title, message.text, user, media,
                previewImages.get(key), mediaTypes.get(key), mediaErrors.containsKey(key),
                media ? LocalStore.fileName(message.text) : null, media && message.text.startsWith(LocalStore.STICKER_LABEL)));
        }
        conversation.update(rows, messages.size() == historyLimit, shouldScrollBottom);
        if (!messages.isEmpty()) {
            LocalStore.Entry latest = messages.get(messages.size() - 1);
            if (!"user".equals(latest.role) && !latest.id.equals(lastSpoken)) {
                lastSpoken = latest.id;
                if (settings.autoSpeak() && resumed) speak(latest.text);
            }
        }
    }
    private void requestConversationMedia(String id) {
        LocalStore.Entry message = conversationMessages.get(id);
        if (message == null || previewLoader == null) return;
        String key = mediaKey(message);
        String type = mediaTypes.get(key);
        if (mediaLoading.contains(key) || mediaErrors.containsKey(key) || previewImages.get(key) != null ||
            (type != null && !type.startsWith("image/"))) return;
        Settings.Connection connection = settings.connection();
        String device = settings.deviceId();
        mediaLoading.add(key);
        previewLoader.load(connection, device, id, result -> {
            mediaLoading.remove(key);
            if (result.error != null) mediaErrors.put(key, result.error);
            else {
                mediaTypes.put(key, result.mime);
                if (result.image != null) previewImages.put(key, result.image);
            }
            if (!isDestroyed() && "chat".equals(tab)) renderConversation(false);
        });
    }
    private void renderSettings() {
        Settings settings=this.settings.managementSettings();
        ScrollView settingsScroll = new ScrollView(this); LinearLayout fields = column(); settingsScroll.addView(fields); body.addView(settingsScroll);
        fields.addView(label("主线与连接", 22, INK));
        if (BuildConfig.LOCAL_WORKBENCH && BuildConfig.PRIVATE_SELF_UPDATE) {
            fields.addView(button("你到底在哪 · 手机感知", () -> WoePerceptionSettings.show(this)));
        }
        Switch captureOwner=new Switch(this);captureOwner.setText("读屏与相机由 World 按需取帧");captureOwner.setChecked(settings.worldCapture());
        captureOwner.setOnCheckedChangeListener((view,on)->settings.worldCapture(on));fields.addView(captureOwner);
        fields.addView(label("开启后，持续观察会话只提供原生采集，不自动上传或唤醒。关闭则使用旧手机版观察通道。切换后重新开启观察会话。",12,MUTED));
        fields.addView(button("当前："+settings.mainTarget()+" · 选择主线", () -> {
            new AlertDialog.Builder(this).setTitle("主线位置").setItems(new String[]{"异机主线","本机主线（工作台版）","电脑备份续聊（工作台版）"},(dialog,index)->{
                try { WorkbenchEntry.selectTarget(this,new String[]{"remote_main","local_main","checkpoint"}[index]); syncGeneration++; restartRunningPet(); build(); if(resumed)startSync(); }
                catch(Exception failure){toast("该主线暂不可用，请安装工作台版并检查本机运行配置");}
            }).show();
        }));
        TextView note = label("从 Coo 的手机通道下载的专属安装包会自动带上连接。普通安装包可在这里手动填写或导入连接。", 15, MUTED);
        note.setPadding(0, dp(8), 0, dp(20)); fields.addView(note);
        fields.addView(label("公网 / 域名服务地址", 13, MUTED));
        EditText endpoint = field("https://你的手机通道地址", false); endpoint.setText(settings.savedDirectEndpoint()); fields.addView(endpoint);
        fields.addView(label("同一局域网直连地址（可选 · 连上同 Wi-Fi 自动切局域网，离开立切域名）", 13, MUTED));
        EditText lanEndpoint = field("http://192.168.x.x:7801（留空则始终走上方域名）", false); lanEndpoint.setText(settings.savedDirectLanEndpoint()); fields.addView(lanEndpoint);
        String routeLabel;
        if (settings.hasCloudDock()) {
            String cid = settings.cloudBotId();
            routeLabel = "当前连接：阿里云通道 · Bot " + cid + (CooDockLanDirect.isActive(cid) ? "（局域网自动直连）" : "（云端中转 · 同 Wi-Fi 自动升级局域网）");
        } else if (settings.hasPublicRelay()) {
            routeLabel = "当前连接：奶 Coo 公网中转";
        } else {
            routeLabel = "当前智能路由：" + (Settings.isLanReachable() ? "局域网高速直连 (" + settings.lanEndpoint() + ")" : "公网域名通道 (" + settings.remoteEndpoint() + ")") + " · 断点续传已开启";
        }
        TextView routeStatus = label(routeLabel, 12, GREEN);
        routeStatus.setPadding(0, dp(4), 0, dp(8)); fields.addView(routeStatus);
        fields.addView(label("接入密钥（World 直连或奶 Coo 公网中转）", 13, MUTED));
        EditText token = field("保持原密钥（首次连接需填写）", true);
        if (pendingClaimedKey != null && !pendingClaimedKey.isEmpty()) {
            token.setText(pendingClaimedKey);
            pendingClaimedKey = "";
        }
        fields.addView(token);
        Button claimBtn = button("✦  前往 htina.top 领取测试密钥 ▸", () -> { tab = "htina_claim"; build(); });
        claimBtn.setTextColor(ON_GREEN);
        claimBtn.setBackground(round(GREEN, 999));
        fields.addView(claimBtn);
        fields.addView(label("局域网可使用 HTTP；公网请使用 HTTPS。切换网络时游标与待发队列自动断点续传。", 12, MUTED));
        fields.addView(button(settings.hasPublicRelay() ? "保存并连接（留空密钥可恢复已保存的直连）" : "保存并连接", () -> {
            try {
                String value = token.getText().toString().trim();
                if (value.startsWith("mck_")) {
                    settings.savePublicRelay(Settings.PUBLIC_RELAY_ORIGIN, value);
                } else if (!value.isEmpty() || !settings.hasPublicRelay() || endpoint.getText().length() != 0) {
                    if (value.isEmpty()) value = settings.savedDirectToken(endpoint.getText().toString());
                    settings.save(endpoint.getText().toString(), value);
                    settings.lanEndpoint(lanEndpoint.getText().toString());
                }
                settings.backgroundEnabled(true);
                new Thread(() -> {
                    Settings.setLanReachable(CooHttp.probeLan(settings, store));
                    runOnUiThread(() -> {
                        syncGeneration++; runtime.configurationChanged();
                        restartRunningPet();
                        connectionStatus = Settings.isLanReachable() ? "已切局域网直连" : "正在连接";
                        historyLimit = 100; tab = "chat"; build();
                        if (resumed) { startSync(); requestNotificationsIfNeeded(); }
                    });
                }, "coodock-save-probe").start();
            } catch (Exception error) { toast(error instanceof IllegalArgumentException ? error.getMessage() : "无法保存连接，请重新填写密钥"); }
        }));
        fields.addView(button("导入连接文件", this::importConnection));
        if (ApkBootstrap.read(this) != null) fields.addView(button("使用此安装包的 Coo 连接", () -> {
            try {
                if (!settings.importBundledConnection(this)) { toast("此安装包没有连接信息"); return; }
                syncGeneration++; runtime.configurationChanged();
                restartRunningPet();
                connectionStatus = "正在连接"; historyLimit = 100; tab = "chat"; build();
                if (resumed) startSync();
            } catch (Exception invalid) { toast("安装包中的连接信息无效"); }
        }));
        fields.addView(label("可选跨网连接", 17, INK));
        fields.addView(label("使用 EasyTier 时，可将本机 SOCKS5 代理用于当前 Coo 连接。请先在手机上配置只监听 127.0.0.1 的代理；也可以不用代理，直接填写 EasyTier 回环端口转发地址。星邮等独立连接不经过此设置。", 12, MUTED));
        EditText proxyPort = field("本机 SOCKS5 端口，例如 1080", false);
        proxyPort.setInputType(android.text.InputType.TYPE_CLASS_NUMBER);
        if (settings.socksProxyPort() > 0) proxyPort.setText(String.valueOf(settings.socksProxyPort()));
        fields.addView(proxyPort);
        fields.addView(label(settings.socksProxyPort() > 0 ? "当前连接的本机代理已开启" : "当前连接的本机代理未开启", 12, MUTED));
        fields.addView(button("启用本机代理", () -> {
            final int port;
            try {
                port = Integer.parseInt(proxyPort.getText().toString().trim());
                if (port < 1 || port > 65535 || settings.endpoint().isEmpty()) throw new IllegalArgumentException();
            } catch (RuntimeException invalid) { toast("请先保存 Coo 地址并填写 1 至 65535 的代理端口"); return; }
            new AlertDialog.Builder(this).setTitle("启用可选跨网代理")
                    .setMessage("请只使用可信的本机代理、组网和服务器，并确认代理仅监听 127.0.0.1。跨网连接可能产生中继流量和费用，使用风险自负。此选项不会安装或启动 EasyTier。切换后请重开正在运行的小人、看屏和摄像头。")
                    .setNegativeButton("取消", null).setPositiveButton("启用", (dialog, which) -> {
                        settings.socksProxyPort(port); syncGeneration++; runtime.configurationChanged();
                        if (resumed) startSync(); toast("代理已启用；请重开正在运行的小人及观察功能"); build();
                    }).show();
        }));
        if (settings.socksProxyPort() > 0) fields.addView(button("关闭本机代理", () -> {
            settings.socksProxyPort(0); syncGeneration++; runtime.configurationChanged();
            if (resumed) startSync(); toast("代理已关闭；请重开正在运行的小人及观察功能"); build();
        }));
        fields.addView(label("保存连接后会尝试开启后台接收，下面可以随时关闭。", 12, MUTED));
        Switch background = new Switch(this); background.setText("离开页面仍接收消息"); background.setTextColor(INK); background.setTextSize(16);
        background.setPadding(0, dp(18), 0, dp(10)); background.setChecked(settings.backgroundEnabled()); fields.addView(background);
        final boolean[] changing = {false};
        background.setOnCheckedChangeListener((button, enabled) -> {
            if (changing[0]) return;
            try {
                boolean requested = runtime.setBackgroundEnabled(enabled);
                if (!requested && enabled) toast("已保留后台选择，但系统暂未允许启动；请检查手机后台设置");
                if (enabled) requestNotificationsIfNeeded();
            } catch (RuntimeException unavailable) {
                changing[0] = true; background.setChecked(settings.backgroundEnabled()); changing[0] = false;
                toast("无法开启后台，请先保存连接并检查系统设置");
            }
            if (backgroundHint != null) backgroundHint.setText(backgroundDetails());
        });
        backgroundHint = label(backgroundDetails(), 12, MUTED); fields.addView(backgroundHint);
        Switch auto = new Switch(this); auto.setText("自动朗读新回复"); auto.setTextColor(INK); auto.setTextSize(16); auto.setChecked(settings.autoSpeak());
        auto.setPadding(0, dp(14), 0, dp(14)); auto.setOnCheckedChangeListener((b, checked) -> settings.autoSpeak(checked)); fields.addView(auto);
        AppSelfUpdateGate.attachSettingsCard(this, fields, settings, this::toast);
        LinearLayout advanced = column(); advanced.setVisibility(View.GONE);
        Button more = button("高级设置 ▾", null);
        more.setOnClickListener(v -> { boolean show = advanced.getVisibility() != View.VISIBLE; advanced.setVisibility(show ? View.VISIBLE : View.GONE); more.setText(show ? "高级设置 ▴" : "高级设置 ▾"); });
        fields.addView(more); fields.addView(advanced);
        advanced.addView(button("通知设置", () -> openSystem(new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName()))));
        advanced.addView(button("电池优化设置", () -> openSystem(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))));
        advanced.addView(button("华为应用启动管理", this::huaweiStartup));
        advanced.addView(label("语音使用手机已经安装的听写与朗读服务；没有可用服务时，文字功能照常使用。", 12, MUTED));
        advanced.addView(button("停止朗读", () -> { if (speech != null) speech.stop(); }));
        advanced.addView(button("导出此连接的原文与事件", this::export));
        TextView id = label("本机身份\n" + settings.deviceId() + "\n\n手机持久记录 + 服务器对话循环。保存或导入连接后开启后台；系统省电、强行停止和厂商策略仍可暂停服务。开机恢复只在已开启时尝试；打开 App 可重新连接。不自动更改全局省电或免打扰。", 12, MUTED);
        id.setTextIsSelectable(true); id.setPadding(0, dp(20), 0, dp(24)); advanced.addView(id);
    }
    private void send() {
        String text = input.getText().toString();
        if (text.trim().isEmpty()) return;
        if (text.length() > 16000) { toast("单条先控制在 16000 字以内；原稿还在输入框"); return; }
        if (enqueueText(text)) { input.setText(""); draft = ""; }
    }
    /** Kaomoji and quick interaction cards go out directly and leave the draft untouched. */
    private void sendQuick(String text) { enqueueText(text); }
    private void sendConsoleInput(String text) {
        if(text==null||text.trim().isEmpty())return;
        final String clean=text.trim();final Settings.Connection conn;
        try {conn=settings.managementConnection();if(conn.endpoint.isEmpty())throw new IllegalStateException();}
        catch(Exception unavailable){toast("请先配置原主线管理连接");return;}
        final String target=Settings.managementStamp(conn);
        new Thread(()-> {
            String result="控制台未确认接收；原文已留在原管理连接，未重新发送";boolean success=false;
            try {
                JSONObject value=new JSONObject().put("device_id",settings.deviceId()).put("text",clean);
                if (conn.cloudDock) {
                    CooDockCloudClient.requestJson(this, conn, "POST", "/v1/console-input", value);
                    success = true;
                    result = "已写入原主线 Cortico 控制台";
                } else {
                    java.net.HttpURLConnection req=CooHttp.open(conn,"/v1/console-input");
                    try {
                        req.setRequestMethod("POST");req.setConnectTimeout(4000);req.setReadTimeout(8000);
                        req.setRequestProperty("Authorization","Bearer "+conn.token());req.setRequestProperty("Content-Type","application/json; charset=utf-8");req.setDoOutput(true);
                        try(OutputStream out=req.getOutputStream()){out.write(value.toString().getBytes(StandardCharsets.UTF_8));}
                        success=req.getResponseCode()/100==2;
                        if(success)result="已写入原主线 Cortico 控制台";
                    } finally {req.disconnect();}
                }
            } catch(Exception ignored) { }
            if(!success)composerPrefs().edit().putString("console_pending:"+target,clean).commit();
            final String message=result;final boolean accepted=success;
            runOnUiThread(()-> {if(isDestroyed())return;
                toast(message);
                if(accepted&&target.equals(settings.serviceStamp()))renderTranscript(true);
            });
        },"coodock-console-input").start();
    }
    private void showPendingConsoleInput() {
        String value=composerPrefs().getString("console_pending:"+settings.serviceStamp(),"");
        if(value.isEmpty()){toast("此管理连接没有未确认的控制台输入");return;}
        new AlertDialog.Builder(this).setTitle("未确认的控制台输入").setMessage(value+"\n\n原请求可能已执行；这里不会自动重发。")
            .setPositiveButton("复制",(d,w)->((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("控制台原稿",value)))
            .setNegativeButton("关闭",null).show();
    }
    private boolean enqueueText(String text) {
        if(!draftTarget.equals(currentDraftTarget())) { build();toast("连接已改变，请在原会话确认后发送");return false; }
        if (settings.endpoint().isEmpty()) { toast("请先在「连接」中保存手机通道地址"); return false; }
        try {
            store.enqueue(settings.endpoint(), text);
            settings.diagnostics().record(DiagnosticLog.Event.QUEUE, DiagnosticLog.Action.MESSAGE, DiagnosticLog.Result.OK);
            renderTranscript(true); runtime.refresh();
            return true;
        } catch (Exception error) { settings.diagnostics().record(DiagnosticLog.Event.QUEUE, DiagnosticLog.Action.MESSAGE, DiagnosticLog.Result.FAIL); toast("本机记录未保存，原稿已保留"); return false; }
    }
    private void source(LocalStore.Entry message) {
        long generation = syncGeneration;
        String local = "手机已保存的原文\nID: " + message.id + "\n时间: " + message.createdAt + "\n状态: " + stateName(message.state) + "\n来源: " + (message.source == null ? "本机待同步" : message.source) + "\n\n" + message.text;
        new AlertDialog.Builder(this).setTitle("原文与来源").setMessage(local).setPositiveButton("关闭", null)
                .setNeutralButton("读取服务器记录", (d, w) -> {
                    runtime.readSource(message.id, text -> runOnUiThread(() -> { if (resumed && generation == syncGeneration) showText("服务器来源记录", text); }));
                }).show();
    }
    private android.content.SharedPreferences composerPrefs() { return getSharedPreferences("private_composer_v1",MODE_PRIVATE); }
    private String currentDraftTarget() { return OwnerConversationBridge.scopeStamp(this); }
    private ConversationDrafts.Ticket captureComposition() {
        return new ConversationDrafts.Ticket(draftTarget,draftEndpoint,input==null?draft:input.getText().toString());
    }
    private JSONObject compositionJson(ConversationDrafts.Ticket ticket) throws Exception {
        return new JSONObject().put("target",ticket.target).put("endpoint",ticket.endpoint).put("caption",ticket.caption);
    }
    private ConversationDrafts.Ticket compositionFrom(JSONObject value) throws Exception {
        return new ConversationDrafts.Ticket(value.getString("target"),value.getString("endpoint"),value.getString("caption"));
    }
    private void rememberComposition(int request) {
        try { if(!composerPrefs().edit().putString("request:"+request,compositionJson(captureComposition()).toString()).commit())throw new IllegalStateException(); }
        catch(Exception error) {throw new IllegalStateException("无法保存附件所属会话",error);}
    }
    private ConversationDrafts.Ticket takeComposition(int request) {
        String raw=composerPrefs().getString("request:"+request,"");
        composerPrefs().edit().remove("request:"+request).commit();
        try {return compositionFrom(new JSONObject(raw));} catch(Exception unavailable) {return null;}
    }
    private void deferAttachment(int kind,String ref,ConversationDrafts.Ticket ticket) {
        synchronized(drafts) {
            try {
                String key="attachment:"+ticket.target,raw=composerPrefs().getString(key,"");
                org.json.JSONArray items=raw.isEmpty()?new org.json.JSONArray():new org.json.JSONArray(raw);
                JSONObject item=compositionJson(ticket).put("kind",kind).put("ref",ref);
                boolean duplicate=false;
                for(int i=0;i<items.length();i++)if(items.getJSONObject(i).optString("ref").equals(ref))duplicate=true;
                if(!duplicate)items.put(item);
                if(!composerPrefs().edit().putString(key,items.toString()).commit())throw new IllegalStateException();
                postDeferredAttachmentBannerUpdate();
            } catch(Exception error) {throw new IllegalStateException("无法保存待处理附件",error);}
        }
    }
    private boolean deferIfChanged(int kind,String ref,ConversationDrafts.Ticket ticket) {
        if(!isDestroyed()&&ticket.current(currentDraftTarget()))return false;
        deferAttachment(kind,ref,ticket);toast("附件已保留在原会话，返回后可继续发送");return true;
    }
    private void postDeferredAttachmentBannerUpdate() {
        if (isDestroyed()) return;
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            updateDeferredAttachmentBanner();
        } else {
            uiHandler.post(this::updateDeferredAttachmentBanner);
        }
    }
    private void updateDeferredAttachmentBanner() {
        if (isDestroyed() || deferredAttachmentBanner == null) return;
        int count = 0;
        String raw = composerPrefs().getString("attachment:" + draftTarget, "");
        if (!raw.isEmpty()) {
            try {
                count = new org.json.JSONArray(raw).length();
            } catch (Exception ignored) {
                count = 0;
            }
        }
        if (count <= 0) {
            deferredAttachmentBanner.setVisibility(View.GONE);
            return;
        }
        deferredAttachmentBanner.setText("原会话有 " + count + " 个待发送附件 · 点击处理");
        deferredAttachmentBanner.setVisibility(View.VISIBLE);
    }
    private void resumeAttachment() {
        final String key="attachment:"+draftTarget;
        try {
            org.json.JSONArray items=new org.json.JSONArray(composerPrefs().getString(key,"[]"));
            if(items.length()==0) { updateDeferredAttachmentBanner(); return; }
            JSONObject item=items.getJSONObject(0);
            new AlertDialog.Builder(this).setTitle("原会话的待处理附件").setMessage("可继续发送，也可移出待处理列表。")
                .setNegativeButton("保留",null).setNeutralButton("移出列表",(d,w)-> {removeDeferred(key,item);updateDeferredAttachmentBanner();})
                .setPositiveButton("继续发送",(d,w)-> {
                    try {
                        ConversationDrafts.Ticket ticket=compositionFrom(item);
                        if(!ticket.current(currentDraftTarget())) {toast("连接已改变，请回到原会话");return;}
                        int kind=item.getInt("kind");String ref=item.getString("ref");
                        removeDeferred(key,item);
                        updateDeferredAttachmentBanner();
                        if(kind==50)saveImage(android.net.Uri.parse(ref),ticket);
                        else if(kind==60)saveFile(android.net.Uri.parse(ref),ticket);
                        else if(kind==52)savePhoto(new File(ref),ticket);
                        else if(kind==70)saveVoice(new File(ref),ticket);
                    } catch(Exception error) {toast("附件暂时不可读取，原记录已保留");}
                }).show();
        } catch(Exception error) {toast("待处理附件暂时不可读取");}
    }
    private void removeDeferred(String key,JSONObject item) {
        synchronized(drafts) {
            try {
                org.json.JSONArray all=new org.json.JSONArray(composerPrefs().getString(key,"[]")),left=new org.json.JSONArray();
                for(int i=0;i<all.length();i++)if(!all.getJSONObject(i).optString("ref").equals(item.optString("ref")))left.put(all.getJSONObject(i));
                android.content.SharedPreferences.Editor edit=composerPrefs().edit();
                if(left.length()==0)edit.remove(key);else edit.putString(key,left.toString());
                if(!edit.commit())throw new IllegalStateException();
                postDeferredAttachmentBannerUpdate();
            } catch(Exception error) {throw new IllegalStateException("无法更新待处理附件",error);}
        }
    }
    private void saveVoice(File file,ConversationDrafts.Ticket ticket) {
        saveVoice(file, ticket, false);
    }
    private void saveVoice(File file,ConversationDrafts.Ticket ticket,boolean allowFinalizeWait) {
        new Thread(()-> {
            boolean valid = MediaStore.awaitValidRecordedAudio(file, allowFinalizeWait);
            if (!valid) {
                file.delete();
                runOnUiThread(() -> toast("说话时间太短或录音无效"));
                return;
            }
            try {
                byte[] bytes=Files.readAllBytes(file.toPath());
                runOnUiThread(()-> {
                    if(deferIfChanged(70,file.getAbsolutePath(),ticket))return;
                    try {
                        store.enqueueMedia(ticket.endpoint,"audio/mp4",bytes,ticket.caption);
                        file.delete();
                        clearCaption(ticket);
                        pendingScrollToBottom = true;
                        renderTranscript(true);
                        runtime.refresh();
                        toast("语音已保存并加入发送队列");
                    }
                    catch(Exception failure) {deferAttachment(70,file.getAbsolutePath(),ticket);toast("录音已保留在原会话");}
                });
            } catch(Exception failure) {deferAttachment(70,file.getAbsolutePath(),ticket);runOnUiThread(()->toast("录音已保留在原会话"));}
        },"coo-save-voice").start();
    }
    private void dictate() {
        rememberComposition(40);
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN"); intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "说点什么…");
        try { startActivityForResult(intent, 40); } catch (Exception error) { toast("手机没有可用的听写服务，可以使用输入法语音输入"); }
    }
    private boolean allowChatMedia() {
        if(!settings.chatMediaAllowed()){toast("此会话当前仅支持文字；附件未加入发送队列");return false;}return true;
    }
    private void chooseImage() {
        if(!allowChatMedia())return;
        rememberComposition(50);
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
        try { startActivityForResult(intent, 50); } catch (Exception error) { toast("没有可用的图片选择器"); }
    }
    private void chooseFile() {
        if(!allowChatMedia())return;
        if (settings.endpoint().isEmpty()) { toast("请先在连接中保存地址"); return; }
        rememberComposition(60);
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        try { startActivityForResult(intent, 60); } catch (Exception error) { toast("没有可用的文件选择器"); }
    }
    private void addSticker() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/png", "image/jpeg", "image/webp", "image/gif"});
        try { startActivityForResult(intent, 61); } catch (Exception error) { toast("没有可用的图片选择器"); }
    }
    private void chooseChatBackground() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
        try { startActivityForResult(intent, 62); } catch (Exception error) { toast("没有可用的图片选择器"); }
    }
    private void chooseUserAvatar() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
        try { startActivityForResult(intent, 63); } catch (Exception error) { toast("没有可用的图片选择器"); }
    }
    private void chooseBotAvatar() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
        try { startActivityForResult(intent, 64); } catch (Exception error) { toast("没有可用的图片选择器"); }
    }
    private void saveAvatar(android.net.Uri uri, boolean isUser) {
        new Thread(() -> {
            try {
                if (isUser) CooAppearance.importUserAvatar(this, uri);
                else CooAppearance.importBotAvatar(this, uri);
                runOnUiThread(() -> {
                    if (!isDestroyed()) {
                        build();
                        toast(isUser ? "已更换我的对话头像" : "已更换对方对话头像");
                    }
                });
            } catch (Exception error) {
                runOnUiThread(() -> toast("头像未能读取，请换一张图片重试"));
            }
        }, "coo-avatar-import").start();
    }
    /** Any file up to the media limit travels through the same durable queue as photos and voice. */
    private void saveFile(android.net.Uri uri) {
        saveFile(uri,captureComposition());
    }
    private void saveFile(android.net.Uri uri,ConversationDrafts.Ticket ticket) {
        if(deferIfChanged(60,uri.toString(),ticket))return;
        final String endpoint = ticket.endpoint;
        final String caption = ticket.caption;
        if (endpoint.isEmpty()) { toast("请先在连接中保存地址"); return; }
        new Thread(() -> {
            String name = null; long size = -1;
            try (android.database.Cursor cursor = getContentResolver().query(uri, new String[]{android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    if (!cursor.isNull(0)) name = cursor.getString(0);
                    if (!cursor.isNull(1)) size = cursor.getLong(1);
                }
            } catch (RuntimeException ignored) { /* Some providers omit metadata; the bytes still decide. */ }
            if (size > MediaStore.LIMIT) { runOnUiThread(() -> toast("文件超过 8 MiB，暂不能通过手机通道发送")); return; }
            String mime = getContentResolver().getType(uri);
            if (!MediaStore.supported(mime) && name != null && name.lastIndexOf('.') > 0)
                mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT));
            if (!MediaStore.supported(mime)) mime = "application/octet-stream";
            try (InputStream stream = getContentResolver().openInputStream(uri); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                if (stream == null) throw new IllegalStateException();
                byte[] chunk = new byte[8192]; int n;
                while ((n = stream.read(chunk)) >= 0) { if (out.size() + n > MediaStore.LIMIT) throw new IllegalArgumentException("FILE_TOO_LARGE"); out.write(chunk, 0, n); }
                if (out.size() == 0) throw new IllegalStateException();
                final String fileMime=mime,fileName=name;final byte[] bytes=out.toByteArray();
                runOnUiThread(()-> {
                    if(deferIfChanged(60,uri.toString(),ticket))return;
                    try {store.enqueueFile(endpoint,fileMime,bytes,caption,fileName);clearCaption(ticket);renderTranscript(true);runtime.refresh();toast("文件已保存并加入发送队列");}
                    catch(Exception failure) {deferAttachment(60,uri.toString(),ticket);toast("文件未入队，已保留在原会话");}
                });
                settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.MEDIA, DiagnosticLog.Result.OK, DiagnosticLog.Metric.BYTES, out.size(), false);
            } catch (Exception error) {
                deferAttachment(60,uri.toString(),ticket);
                boolean large = "FILE_TOO_LARGE".equals(error.getMessage());
                runOnUiThread(() -> toast(large ? "文件超过 8 MiB，暂不能通过手机通道发送" : "文件未发送，请重新选择"));
            }
        }, "coo-save-file").start();
    }
    private void saveSticker(final android.net.Uri uri) {
        final EditText tagField = new EditText(this);
        tagField.setSingleLine(true);
        tagField.setHint("可选：填写表情含义/标签（如：摸头、无语、比心）");
        tagField.setTextColor(INK);
        tagField.setHintTextColor(MUTED);
        new AlertDialog.Builder(this)
                .setTitle("添加并同步至 Coo 共享表情包库")
                .setMessage("该表情将按 qqfinal 机制计算 SHA-256 存入手机端，并同步并入 Coo 的共享表情包库（发送时以 [表情包:文件名] 传递，不算作普通图片）：")
                .setView(tagField)
                .setNegativeButton("取消", null)
                .setPositiveButton("添加并入库", (d, w) -> {
                    final String label = tagField.getText().toString().trim().isEmpty() ? "表情包" : tagField.getText().toString().trim();
                    new Thread(() -> {
                        try {
                            CooStickers.addAndPushToCoo(this, uri, label, "常用");
                            runOnUiThread(() -> {
                                if (!isDestroyed()) {
                                    if (composerPanel != null) {
                                        composerPanel.reloadStickers();
                                        composerPanel.showStickers();
                                    }
                                    toast("已添加至本机并同步并入 Coo 表情包库");
                                }
                            });
                        } catch (Exception error) {
                            String reason = error.getMessage();
                            runOnUiThread(() -> toast("STICKER_FULL".equals(reason) ? "表情包库已达上限，长按旧表情可删除"
                                    : "STICKER_SIZE".equals(reason) ? "表情包需在 8 MiB 以内" : "请选择 JPEG、PNG、WebP 或 GIF 表情"));
                        }
                    }, "coo-save-sticker").start();
                })
                .show();
    }
    /** Stickers are NOT images: they travel as `[表情包:file]` tokens using the shared `qqfinal`/Coo sticker library! */
    private void sendSticker(String path) {
        if(!allowChatMedia())return;
        final String endpoint = settings.endpoint();
        if (endpoint.isEmpty()) { toast("请先在连接中保存地址"); return; }
        File file = new File(path);
        if (!file.isFile()) { toast("表情包文件不存在"); return; }
        String token = "[表情包:" + file.getName() + "]";
        enqueueText(token);
    }
    private void removeSticker(String path) {
        new AlertDialog.Builder(this).setTitle("从表情夹删除？").setMessage("只删除这台手机上的收藏，已经发出的表情不受影响。")
                .setNegativeButton("取消", null).setPositiveButton("删除", (dialog, which) -> {
                    CooStickers.remove(this, path); if (composerPanel != null) composerPanel.reloadStickers();
                }).show();
    }
    private void saveChatBackground(android.net.Uri uri) {
        new Thread(() -> {
            try {
                CooAppearance.importBackground(this, uri);
                runOnUiThread(() -> { if (!isDestroyed()) { if ("appearance".equals(tab)) build(); toast("聊天背景已更新，可调节遮罩浓度保证文字清晰"); } });
            } catch (Exception | OutOfMemoryError error) { runOnUiThread(() -> toast("这张图片无法用作背景，请换一张")); }
        }, "coo-chat-background").start();
    }
    private void takePhoto() {
        if(!allowChatMedia())return;
        if (settings.endpoint().isEmpty()) { toast("请先连接自己的 Coo"); return; }
        if (CameraCaptureService.active()) { toast("请先停止摄像头观察，再拍照"); return; }
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, 53); return;
        }
        try {
            rememberComposition(52);
            File photo = File.createTempFile("coo-photo-", ".jpg", getCacheDir());
            pendingPhoto = photo.getName();
            android.net.Uri uri = new android.net.Uri.Builder().scheme("content").authority(getPackageName() + ".camera").appendPath(pendingPhoto).build();
            Intent intent = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(android.provider.MediaStore.EXTRA_OUTPUT, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            intent.setClipData(ClipData.newRawUri("photo", uri));
            startActivityForResult(intent, 52);
        } catch (Exception error) { pendingPhoto = null; toast("无法打开系统相机"); }
    }
    private void savePhoto(File file) {
        savePhoto(file,captureComposition());
    }
    private void savePhoto(File file,ConversationDrafts.Ticket ticket) {
        if(deferIfChanged(52,file.getAbsolutePath(),ticket))return;
        final String endpoint = ticket.endpoint, caption = ticket.caption;
        new Thread(() -> {
            try {
                byte[] data = CapturedPhoto.prepare(file);
                runOnUiThread(()-> {
                    if(deferIfChanged(52,file.getAbsolutePath(),ticket))return;
                    try {store.enqueueMedia(endpoint,"image/jpeg",data,caption);file.delete();clearCaption(ticket);renderTranscript(true);runtime.refresh();toast("照片已保存并加入发送队列");}
                    catch(Exception failure) {deferAttachment(52,file.getAbsolutePath(),ticket);toast("照片未入队，已保留在原会话");}
                });
                settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.MEDIA, DiagnosticLog.Result.OK, DiagnosticLog.Metric.BYTES, data.length, false);
            } catch (Exception failure) { deferAttachment(52,file.getAbsolutePath(),ticket);runOnUiThread(() -> toast("照片暂未发送，原照片保留在应用缓存")); }
        }, "coo-save-photo").start();
    }
    private void scheduleHoldMaxDurationTimeout(long sessionId) {
        cancelHoldMaxDurationTimeout();
        holdMaxDurationTimeout = () -> onHoldMaxDurationReached(sessionId);
        uiHandler.postDelayed(holdMaxDurationTimeout, 61_500L);
    }
    private void cancelHoldMaxDurationTimeout() {
        if (holdMaxDurationTimeout != null) {
            uiHandler.removeCallbacks(holdMaxDurationTimeout);
            holdMaxDurationTimeout = null;
        }
    }
    private void onHoldMaxDurationReached(long sessionId) {
        if (sessionId == 0L || activeHoldSessionId != sessionId || recorder == null) return;
        if (holdCancelPending) {
            cancelHoldRecording(sessionId);
        } else {
            finishRecording(sessionId, true);
        }
    }
    private boolean startHoldRecording() {
        if(!allowChatMedia())return false;
        if (recorder != null) {
            if (activeHoldSessionId != 0L) cancelHoldRecording(activeHoldSessionId);
            else {
                try { recorder.release(); } catch (Exception ignored) {}
                recorder = null;
                if (recording != null) { recording.delete(); recording = null; }
            }
        }
        File tempFile = null;
        MediaRecorder tempRecorder = null;
        final long sessionId = ++nextHoldSessionId;
        try {
            ConversationDrafts.Ticket ticket = captureComposition();
            tempFile = File.createTempFile("coo-voice-", ".m4a", getCacheDir());
            tempRecorder = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(this) : new MediaRecorder();
            tempRecorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            tempRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            tempRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            tempRecorder.setAudioSamplingRate(16000); tempRecorder.setAudioEncodingBitRate(64000);
            tempRecorder.setOutputFile(tempFile.getAbsolutePath()); tempRecorder.setMaxDuration(60000);
            tempRecorder.setOnInfoListener((r,what,extra) -> {
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                    uiHandler.post(() -> onHoldMaxDurationReached(sessionId));
                }
            });
            NativeBridgeOwner.stopSpeakingIfRunning();
            holdPeakAmplitude = 0;
            tempRecorder.prepare(); tempRecorder.start();
            recordingTarget = ticket;
            recording = tempFile;
            recorder = tempRecorder;
            activeHoldSessionId = sessionId;
            holdRecordingStartedAt = android.os.SystemClock.elapsedRealtime();
            tempFile = null;
            tempRecorder = null;
            scheduleHoldMaxDurationTimeout(sessionId);
            settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.OK);
            return true;
        } catch (Exception error) {
            settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.START, DiagnosticLog.Result.FAIL);
            if (tempRecorder != null) {
                try { tempRecorder.reset(); } catch (Exception ignored) {}
                try { tempRecorder.release(); } catch (Exception ignored) {}
            }
            if (tempFile != null) tempFile.delete();
            activeHoldSessionId = 0L;
            recordingTarget = null;
            cancelHoldMaxDurationTimeout();
            toast("无法录音，请检查麦克风权限");
            return false;
        }
    }
    private void cancelHoldRecording(long sessionId) {
        if (sessionId == 0L || activeHoldSessionId != sessionId) return;
        activeHoldSessionId = 0L;
        holdPeakAmplitude = 0;
        cancelHoldMaxDurationTimeout();
        resetHoldRecordingUi();
        MediaRecorder active = recorder; File file = recording; recorder = null; recording = null; recordingTarget = null;
        if (active != null) {
            try { active.stop(); } catch (Exception ignored) { }
            finally { try { active.release(); } catch (Exception ignored) { } }
        }
        if (file != null) file.delete();
        toast("已取消发送语音");
    }
    private void finishRecording(long sessionId, boolean maxDurationReached) {
        if (sessionId == 0L || activeHoldSessionId != sessionId) return;
        activeHoldSessionId = 0L;
        cancelHoldMaxDurationTimeout();
        long elapsedMs = Math.max(0L, android.os.SystemClock.elapsedRealtime() - holdRecordingStartedAt);
        resetHoldRecordingUi();
        final ConversationDrafts.Ticket ticket=recordingTarget;
        MediaRecorder active = recorder; File file = recording; recorder=null; recording=null; recordingTarget=null;
        if (active == null || file == null) return;
        try {
            int amp = active.getMaxAmplitude();
            if (amp > holdPeakAmplitude) holdPeakAmplitude = amp;
        } catch (RuntimeException ignored) {}
        int peakAmp = holdPeakAmplitude;
        holdPeakAmplitude = 0;
        boolean stopOk = false;
        try { active.stop(); stopOk = true; }
        catch (RuntimeException stopError) { stopOk = false; }
        finally { try { active.release(); } catch (Exception ignored) { } }
        if ((!stopOk && !maxDurationReached) || (!maxDurationReached && elapsedMs < 550L)) {
            file.delete();
            toast("说话时间太短");
            return;
        }
        int audioMode = NativeSurfaceServer.currentAudioMode(this);
        boolean btConnected = NativeBridgeOwner.isBluetoothAudioOutputConnected(this);
        boolean silent = MicAndNotifyPolicy.isSilentRecording(elapsedMs, peakAmp);
        settings.diagnostics().recordRecordingResult(elapsedMs, peakAmp, audioMode, btConnected, silent);
        if (silent) {
            file.delete();
            toast(MicAndNotifyPolicy.SILENT_RECORDING_MESSAGE);
            return;
        }
        if (maxDurationReached) toast("单条语音已达 60 秒上限，自动发送中…");
        if (ticket != null) saveVoice(file, ticket, maxDurationReached);
        else file.delete();
    }
    private void saveImage(android.net.Uri uri) {
        saveImage(uri,captureComposition());
    }
    private void saveImage(android.net.Uri uri,ConversationDrafts.Ticket ticket) {
        if(deferIfChanged(50,uri.toString(),ticket))return;
        final String endpoint = ticket.endpoint;
        final String caption = ticket.caption;
        if (endpoint.isEmpty()) { toast("请先在连接中保存地址"); return; }
        new Thread(() -> {
            try (InputStream stream = getContentResolver().openInputStream(uri); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                String mime = getContentResolver().getType(uri);
                if (stream == null || !MediaStore.supported(mime) || !mime.startsWith("image/")) throw new IllegalArgumentException();
                byte[] chunk = new byte[8192]; int n;
                while ((n=stream.read(chunk)) >= 0) { if (out.size() + n > MediaStore.LIMIT) throw new IllegalArgumentException(); out.write(chunk,0,n); }
                final byte[] bytes=out.toByteArray();
                runOnUiThread(()-> {
                    if(deferIfChanged(50,uri.toString(),ticket))return;
                    try {store.enqueueMedia(endpoint,mime,bytes,caption);clearCaption(ticket);renderTranscript(true);runtime.refresh();toast("图片已保存并加入发送队列");}
                    catch(Exception failure) {deferAttachment(50,uri.toString(),ticket);toast("图片未入队，已保留在原会话");}
                });
                settings.diagnostics().record(DiagnosticLog.Event.MEDIA, DiagnosticLog.Action.MEDIA, DiagnosticLog.Result.OK, DiagnosticLog.Metric.BYTES, out.size(), false);
            } catch (Exception error) { deferAttachment(50,uri.toString(),ticket);runOnUiThread(() -> toast("图片未发送：请选择 8 MiB 内的 JPEG、PNG 或 WebP")); }
        }, "coo-save-image").start();
    }
    private void clearCaption(ConversationDrafts.Ticket ticket) {
        if (input != null && draftTarget.equals(ticket.target) && drafts.clearIfUnchanged(ticket,currentDraftTarget(),input.getText().toString())) { input.setText(""); draft=""; }
    }
    private void openMedia(LocalStore.Entry message) {
        String fileName = LocalStore.fileName(message.text);
        MediaStore.Item local = store.media.get(settings.endpoint(),message.id);
        if (local != null) { displayMedia(local, fileName); return; }
        toast(fileName == null ? "正在读取媒体…" : "正在下载文件…");
        runtime.readMedia(message.id, (item,error) -> runOnUiThread(() -> {
            if (isDestroyed()) return;
            if (item == null) toast(error == null ? "媒体不可用" : error); else displayMedia(item, fileName);
        }));
    }
    /** Files open in, or are shared to, another app through a read-only grant; Coo never runs them itself. */
    private void offerFile(MediaStore.Item item, String fileName) {
        String name = fileName;
        if (name == null) {
            String ext = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(item.mime);
            name = "附件" + (ext == null ? "" : "." + ext);
        }
        final android.net.Uri uri;
        try { uri = MediaShareProvider.publish(this, item, name); }
        catch (Exception error) { toast("文件暂时无法打开，请检查手机存储"); return; }
        final String title = name;
        new AlertDialog.Builder(this).setTitle(title).setItems(new String[]{"用其他应用打开", "分享或另存"}, (dialog, which) -> {
            Intent intent = which == 0 ? new Intent(Intent.ACTION_VIEW).setDataAndType(uri, item.mime)
                    : new Intent(Intent.ACTION_SEND).setType(item.mime).putExtra(Intent.EXTRA_STREAM, uri);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION); intent.setClipData(ClipData.newRawUri(title, uri));
            try { startActivity(Intent.createChooser(intent, which == 0 ? "打开文件" : "分享文件")); }
            catch (Exception unavailable) { toast("没有可以处理此文件的应用"); }
        }).setNegativeButton("关闭", null).show();
    }
    private void displayMedia(MediaStore.Item item, String fileName) {
        if (fileName != null || !(item.mime.startsWith("image/") || item.mime.startsWith("audio/"))) { offerFile(item, fileName); return; }
        if (item.mime.startsWith("image/")) {
            BitmapFactory.Options bounds = new BitmapFactory.Options(); bounds.inJustDecodeBounds=true;
            BitmapFactory.decodeFile(item.file.getAbsolutePath(),bounds);
            BitmapFactory.Options options = new BitmapFactory.Options(); options.inSampleSize=1;
            while (bounds.outWidth / options.inSampleSize > 1200 || bounds.outHeight / options.inSampleSize > 1200) options.inSampleSize*=2;
            android.graphics.Bitmap image = BitmapFactory.decodeFile(item.file.getAbsolutePath(),options);
            if (image == null) { toast("图片无法解码"); return; }
            ImageView view = new ImageView(this); view.setAdjustViewBounds(true); view.setImageBitmap(image);
            new AlertDialog.Builder(this).setTitle("图片").setView(view).setPositiveButton("关闭",null).show();
        } else {
            try {
                if (player != null) { try { player.release(); } catch (RuntimeException ignored) {} player = null; }
                JSONObject res = NativeBridgeOwner.playManualAudio(this, item.file.getAbsolutePath());
                if (res != null && res.optBoolean("ok")) toast("正在播放语音");
                else toast("手机无法播放这段语音");
            } catch (Exception error) { toast("手机无法播放这段语音"); }
        }
    }
    private void speak(String text) {
        if (!speechReady) { toast("手机 TTS 尚未就绪或未安装"); return; }
        int max = TextToSpeech.getMaxSpeechInputLength();
        speech.stop();
        for (int start = 0; start < text.length(); start += max) speech.speak(text.substring(start, Math.min(text.length(), start + max)), TextToSpeech.QUEUE_ADD, null, "tina-" + start);
    }
    private void export() {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT); intent.addCategory(Intent.CATEGORY_OPENABLE); intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, "Coo-手机原文-" + java.time.LocalDate.now() + ".json");
        try { startActivityForResult(intent, 41); } catch (Exception error) { toast("没有可用的文件保存器"); }
    }
    private void importConnection() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        try { startActivityForResult(intent, 42); } catch (Exception unavailable) { toast("没有可用的文件选择器"); }
    }
    private void requestNotificationsIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 43);
        }
    }
    private String backgroundDetails() {
        android.app.NotificationManager manager = (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        android.os.PowerManager power = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        android.app.NotificationChannel msgChannel = manager.getNotificationChannel(MobileService.MESSAGE_CHANNEL);
        int channelImportance = msgChannel == null ? -1 : msgChannel.getImportance();
        return (settings.backgroundEnabled() ? runtime.isServiceActive() ? "后台服务正在运行。" : "已选择后台；服务尚未运行，打开页面会尝试恢复。" : "后台已关闭，离开页面即暂停同步。")
                + (manager.areNotificationsEnabled() ? "通知可用。" : "系统通知未允许，新回复可能没有通知栏提醒。")
                + MicAndNotifyPolicy.formatChannelImportanceStatus(channelImportance, manager.areNotificationsEnabled())
                + (power.isIgnoringBatteryOptimizations(getPackageName()) ? "此 App 已获电池优化豁免。" : "仍受系统电池优化影响。")
                + " 前台约 2 秒、后台约 10 秒检查；网络恢复会立即重试。休眠时系统仍可延后联网。首次历史补齐静默，新提示默认不显示正文。";
    }
    private void openSystem(Intent intent) {
        try { startActivity(intent); }
        catch (RuntimeException unavailable) {
            try { startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    android.net.Uri.parse("package:" + getPackageName()))); }
            catch (RuntimeException missing) { toast("请在系统设置中打开此 App 的详情页"); }
        }
    }
    private void huaweiStartup() {
        try {
            startActivity(new Intent().setComponent(new android.content.ComponentName("com.huawei.systemmanager",
                    "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")));
        } catch (RuntimeException unavailable) {
            toast("若系统没有直达入口，请到手机管家 → 应用启动管理，为奶coo按需设置");
            openSystem(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    android.net.Uri.parse("package:" + getPackageName())));
        }
    }
    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == 43) {
            if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) toast("通知未开启；后台可继续尝试联网，通知栏消息提醒不可用");
            else showNotificationIntroductionOnce();
            if (backgroundHint != null) backgroundHint.setText(backgroundDetails());
        }
        if (request == 51 && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) toast("已允许麦克风，长按输入框即可说话录音");
        if (request == 53) { if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) takePhoto(); else toast("未允许相机，仍可选择已有图片"); }
        if (request == 54) { if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) startCameraObservation(); else toast("未允许相机，摄像头没有开启"); }
        if (request == 55) { if (composerPanel != null) composerPanel.refreshRecentPhotos(); }
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == WorldWorkspace.PICK_WORLD) { if(result==RESULT_OK && data!=null && data.getData()!=null && worldWorkspace!=null)worldWorkspace.importPackage(data.getData());return; }
        if (request == PublicWorldPanel.PICK_WEB_FILE) {
            if (publicWorldPanel != null) publicWorldPanel.onFileResult(result, data);
            return;
        }
        if (request == 52) {
            ConversationDrafts.Ticket ticket=takeComposition(52);
            String name = pendingPhoto; pendingPhoto = null;
            if (name != null && name.matches("coo-photo-[0-9]+\\.jpg")) {
                File photo = new File(getCacheDir(), name);
                if (result == RESULT_OK && ticket!=null) savePhoto(photo,ticket); else if (photo.length() == 0) photo.delete();
            }
            return;
        }
        if (request == 107) {
            if (result == RESULT_OK && data != null) {
                Intent service = new Intent(this, ScreenCaptureService.class).setAction(ScreenCaptureService.START).putExtra(ScreenCaptureService.RESULT, result).putExtra(ScreenCaptureService.DATA, data);
                try { startForegroundService(service); toast("正在开启屏幕感知"); } catch (Exception error) { toast("系统未能启动屏幕感知"); }
            } else toast("未开启屏幕共享");
            return;
        }
        if (request == AudioRelayPanel.IMPORT_WAV) {
            if (result == RESULT_OK && data != null) {
                if (!"audio".equals(tab) || audioPanel == null) { tab = "audio"; build(); }
                audioPanel.importedFiles(data);
            }
            return;
        }
        ConversationDrafts.Ticket composition=(request==50||request==60||request==40)?takeComposition(request):null;
        if (result != RESULT_OK || data == null) return;
        if ((request == 50 || request==60) && data.getData() != null) {
            try {
                if((data.getFlags()&Intent.FLAG_GRANT_READ_URI_PERMISSION)!=0)
                    getContentResolver().takePersistableUriPermission(data.getData(),Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch(Exception unsupported) { }
            if(composition==null) {toast("原会话信息不可用，请在目标会话重新选择附件");return;}
            if(request==50)saveImage(data.getData(),composition);else saveFile(data.getData(),composition);return;
        }
        if (request == 61 && data.getData() != null) { saveSticker(data.getData()); return; }
        if (request == 62 && data.getData() != null) { saveChatBackground(data.getData()); return; }
        if (request == 63 && data.getData() != null) { saveAvatar(data.getData(), true); return; }
        if (request == 64 && data.getData() != null) { saveAvatar(data.getData(), false); return; }
        if (request == 40 && composition!=null) {
            ArrayList<String> words = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (words != null && !words.isEmpty()) {
                if(composition.current(currentDraftTarget())&&input!=null&&draftTarget.equals(composition.target)) {input.append(words.get(0));input.setSelection(input.length());}
                else {drafts.save(composition.target,drafts.read(composition.target)+words.get(0));toast("听写已保留在原会话");}
            }
        } else if (request == 42 && data.getData() != null) {
            android.net.Uri uri = data.getData();
            java.util.concurrent.ExecutorService importer = Executors.newSingleThreadExecutor();
            importer.execute(() -> {
                try (InputStream stream = getContentResolver().openInputStream(uri); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                    if (stream == null) throw new IllegalArgumentException();
                    byte[] chunk = new byte[4096]; int count;
                    while ((count = stream.read(chunk)) >= 0) {
                        if (bytes.size() + count > 16384) throw new IllegalArgumentException();
                        bytes.write(chunk, 0, count);
                    }
                    settings.importConnection(bytes.toString("UTF-8"));
                    // This explicit setup gesture configures the requested always-connected mobile channel.
                    settings.backgroundEnabled(true);
                    runtime.configurationChanged();
                    restartRunningPet();
                    runOnUiThread(() -> {
                        if (isDestroyed()) return;
                        syncGeneration++; connectionStatus = "连接已导入，正在同步"; historyLimit = 100; tab = "chat"; build();
                        if (resumed) { startSync(); requestNotificationsIfNeeded(); }
                        toast("连接已导入并开启后台；密钥已存入本机加密设置");
                    });
                } catch (Exception invalid) {
                    runOnUiThread(() -> { if (!isDestroyed()) toast("导入失败：请选择不超过 16 KiB、包含 endpoint 和 token 的 JSON 文件"); });
                } finally { importer.shutdown(); }
            });
        } else if (request == 41 && data.getData() != null) {
            android.net.Uri uri = data.getData(); String endpoint = settings.endpoint();
            java.util.concurrent.ExecutorService writer = Executors.newSingleThreadExecutor();
            writer.execute(() -> {
                try (OutputStream output = getContentResolver().openOutputStream(uri)) {
                    if (output == null) throw new IllegalStateException();
                    output.write(store.export(endpoint, settings.deviceId()).toString(2).getBytes(StandardCharsets.UTF_8));
                    runOnUiThread(() -> toast("原文与事件已导出，不含接入密钥"));
                } catch (Exception error) { runOnUiThread(() -> toast("导出失败，手机记录仍在")); }
                finally { writer.shutdown(); }
            });
        }
    }
    private String stateName(String state) {
        switch (state == null ? "" : state) {
            case "queued": return "手机已保存 · 待发送";
            case "accepted": return "服务器已保存";
            case "delivered": return "已进入对话上下文";
            case "discarded": return "服务器已撤出待处理队列";
            case "conflict": return "同 ID 内容冲突 · 请检查服务器";
            case "rejected": return "当前 World 不接收此类文件";
            case "interrupted": return "本次已中断 · 后续可继续";
            case "media_denied": return "此会话不支持附件 · 原文件已保留";
            case "delivery_unknown": return "送达状态未知 · 原文已保留";
            default: return "手机已接收";
        }
    }
    private String time(String value) { try { return timeFormat.format(Instant.parse(value)); } catch (Exception error) { return value; } }
    private void empty(String title, String text) { LinearLayout card = card(title, text, PANEL); card.setPadding(dp(20), dp(24), dp(20), dp(24)); transcript.addView(card); }
    private LinearLayout card(String title, String text, int color) {
        LinearLayout card = column(); card.setBackground(cardOutline(color, 20)); card.setPadding(dp(18), dp(15), dp(18), dp(14));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.setMargins(0, dp(6), 0, dp(8)); card.setLayoutParams(p);
        TextView heading = label(title, 11, GREEN); heading.setTypeface(Typeface.MONOSPACE, Typeface.BOLD); heading.setPadding(0, 0, 0, dp(8)); card.addView(heading);
        TextView content = label(text, 15, INK); content.setTextIsSelectable(true); content.setLineSpacing(dp(3), 1.12f); card.addView(content); return card;
    }
    private EditText field(String hint, boolean password) {
        EditText field = new EditText(this); field.setSingleLine(true); field.setTextColor(INK); field.setHintTextColor(MUTED); field.setHint(hint); field.setTextSize(15);
        field.setInputType(password ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        field.setBackground(cardOutline(PANEL, 16)); field.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, dp(50)); p.setMargins(0, dp(6), 0, dp(14)); field.setLayoutParams(p); return field;
    }
    private TextView label(String text, int size, int color) { TextView view = new TextView(this); view.setText(text); view.setTextSize(size); view.setTextColor(color); return view; }
    private Button button(String title, Runnable action) {
        Button button = new Button(this); button.setText(title); button.setAllCaps(false); button.setTextSize(13.5f); button.setTextColor(INK);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setMinWidth(0); button.setMinimumWidth(0); button.setMinHeight(dp(44)); button.setMinimumHeight(dp(44));
        button.setBackground(cardOutline(PANEL, 999));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2); lp.setMargins(0, dp(4), 0, dp(6)); button.setLayoutParams(lp);
        button.setPadding(dp(16), dp(8), dp(16), dp(8)); button.setOnClickListener(v -> action.run()); return button;
    }
    private LinearLayout column() { LinearLayout layout = new LinearLayout(this); layout.setOrientation(LinearLayout.VERTICAL); return layout; }
    private LinearLayout row() { LinearLayout layout = new LinearLayout(this); layout.setOrientation(LinearLayout.HORIZONTAL); return layout; }
    private GradientDrawable round(int color, int radius) { GradientDrawable shape = new GradientDrawable(); shape.setColor(color); shape.setCornerRadius(dp(radius)); return shape; }
    private GradientDrawable cardOutline(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        shape.setStroke(dp(1), DIVIDER);
        return shape;
    }
    private int dp(float n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private void toast(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }
    private void showText(String title, String text) { new AlertDialog.Builder(this).setTitle(title).setMessage(text).setPositiveButton("关闭", null).show(); }
}
