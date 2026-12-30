package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/** One runtime owns this IO loop. Polling never wakes a model by itself. */
final class SyncClient {
    interface Listener {
        void update(String status, boolean changed);
        default void received(int replies, int facts) {}
        default void worldEvents(JSONArray events) {}
    }
    interface SourceListener { void result(String text); }
    interface MediaListener { void result(MediaStore.Item item, String error); }
    private final LocalStore store;
    private final Settings settings;
    private final Settings.Connection connectionSettings;
    private final PublicRelayClient publicRelay;
    private final boolean directFeed;
    private final Listener listener;
    private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "coo-sync-loop"));
    private final ExecutorService outboxExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "coo-outbox"));
    private final ExecutorService nativeExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "coo-native-device"));
    private final ExecutorService audioAutoPlayExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "coo-audio-autoplay"));
    private volatile boolean stopped;
    private final Object scheduleLock = new Object();
    private ScheduledFuture<?> scheduledTick;
    private long scheduleGeneration;
    private boolean started;
    private boolean tickRunning;
    private boolean forceWakePending;
    private volatile long lastActivityAt;
    private final Set<HttpURLConnection> active = new HashSet<>();
    private final Object requestLock = new Object();
    private String serverId = "";
    private volatile boolean supportsCooEvents;
    private boolean supportsWorldIndex;
    private long lastWorldIndex;
    private volatile boolean serverMediaStreamSupported;
    private String lastStatus = "";
    private DiagnosticLog.Result lastOutcome;
    private final AtomicBoolean outboxRunning = new AtomicBoolean();
    private volatile long nextOutboxAttempt;
    private volatile String outboxProblem = "";
    private int outboxFailures;
    private volatile boolean foreground = true;
    private volatile boolean petVisible;
    private volatile boolean screenInteractive = true;
    private volatile boolean voiceAlertsEnabled;
    private final Object wakeLockGuard = new Object();
    private android.os.PowerManager.WakeLock screenOffWakeLock;
    private volatile long nextSyncAttempt;
    private volatile int syncFailures;
    private String notificationServer = "";
    private boolean notificationBaselineReady;
    private boolean cooBaselineReady;
    private boolean cooPollRequired;
    SyncClient(LocalStore store, Settings settings, Listener listener) {
        this.store = store; this.settings = settings; this.listener = listener;
        connectionSettings = settings.chatConnection();
        publicRelay = connectionSettings.publicRelay ? new PublicRelayClient(settings, connectionSettings) : null;
        directFeed = publicRelay == null && !connectionSettings.cloudDock
                && !PrivateConversationScope.isPrivate(connectionSettings.endpoint);
        lastActivityAt = android.os.SystemClock.elapsedRealtime();
    }
    static long computePollIntervalMs(
            boolean screenInteractive,
            boolean publicRelay,
            boolean cloudDock,
            boolean lanActive,
            boolean foreground,
            boolean petVisible,
            long idleMs,
            boolean hasPendingOutbox) {
        return SyncPollSchedule.computePollIntervalMs(
                screenInteractive, publicRelay, cloudDock, lanActive,
                foreground, petVisible, idleMs, hasPendingOutbox);
    }
    private boolean currentChatScope() {
        try {return connectionSettings.storageKey().equals(settings.chatConnection().storageKey());}
        catch(Exception unavailable){return false;}
    }
    void start() {
        synchronized (scheduleLock) {
            if (stopped || started) return;
            started = true;
            lastActivityAt = android.os.SystemClock.elapsedRealtime();
            scheduleAfterLocked(0L);
        }
    }
    private void scheduleAfterLocked(long delayMs) {
        if (stopped) return;
        final long gen = ++scheduleGeneration;
        if (scheduledTick != null) {
            scheduledTick.cancel(false);
            scheduledTick = null;
        }
        try {
            scheduledTick = executor.schedule(() -> runScheduledTick(gen), Math.max(0L, delayMs), TimeUnit.MILLISECONDS);
        } catch (RejectedExecutionException error) {
            if (!stopped) throw error;
        }
    }
    private void runScheduledTick(long gen) {
        final boolean forced;
        synchronized (scheduleLock) {
            if (stopped || gen != scheduleGeneration) return;
            scheduledTick = null;
            tickRunning = true;
            forced = forceWakePending;
            forceWakePending = false;
        }
        try {
            if (forced) nextSyncAttempt = 0L;
            long now = android.os.SystemClock.elapsedRealtime();
            if (now >= nextSyncAttempt) tick(forced);
        } finally {
            boolean needDelaySample = false;
            synchronized (scheduleLock) {
                if (!stopped && gen == scheduleGeneration) {
                    tickRunning = false;
                    if (forceWakePending) {
                        scheduleAfterLocked(0L);
                    } else {
                        needDelaySample = true;
                    }
                }
            }
            if (needDelaySample) {
                boolean hasPendingOutbox = queryHasPendingOutbox();
                synchronized (scheduleLock) {
                    if (!stopped && gen == scheduleGeneration) {
                        scheduleAfterLocked(computeNextDelayMs(android.os.SystemClock.elapsedRealtime(), hasPendingOutbox));
                    }
                }
            }
        }
    }
    private boolean queryHasPendingOutbox() {
        if (stopped) return false;
        String endpoint = connectionSettings.storageKey();
        if (endpoint.isEmpty()) return false;
        return store.pendingCount(endpoint) > 0
                || (supportsCooEvents && store.hasPendingPetTouches(endpoint));
    }
    private long computeNextDelayMs(long now, boolean hasPendingOutbox) {
        String endpoint = connectionSettings.storageKey();
        if (endpoint.isEmpty()) return 60_000L;
        boolean lanActive = connectionSettings.cloudDock && CooDockLanDirect.isActive(connectionSettings.cloudBotId());
        long idleMs = Math.max(0L, now - lastActivityAt);
        long interval = SyncPollSchedule.computePollIntervalMs(
                screenInteractive, publicRelay != null, connectionSettings.cloudDock,
                lanActive, foreground, petVisible, idleMs, hasPendingOutbox, voiceAlertsEnabled);
        if (nextSyncAttempt > now) interval = Math.max(interval, nextSyncAttempt - now);
        return interval;
    }
    void refresh() {
        synchronized (scheduleLock) {
            if (stopped || !started) return;
            lastActivityAt = android.os.SystemClock.elapsedRealtime();
            nextSyncAttempt = 0L;
            // Native actions must not wait behind chat I/O. The forced tick
            // handles chat and outbox only, except on a fresh handshake.
            pollNative(true);
            forceWakePending = true;
            if (!tickRunning) scheduleAfterLocked(0L);
        }
    }
    private void rescheduleIfSleeping() {
        final long capturedGen;
        synchronized (scheduleLock) {
            if (stopped || !started || tickRunning || forceWakePending) return;
            capturedGen = scheduleGeneration;
        }
        submit(() -> {
            if (stopped) return;
            boolean hasPendingOutbox = queryHasPendingOutbox();
            synchronized (scheduleLock) {
                if (stopped || !started || tickRunning || forceWakePending
                        || capturedGen != scheduleGeneration) {
                    return;
                }
                scheduleAfterLocked(computeNextDelayMs(android.os.SystemClock.elapsedRealtime(), hasPendingOutbox));
            }
        });
    }
    void setForeground(boolean value) {
        boolean becameForeground = !foreground && value;
        boolean becameBackground = foreground && !value;
        foreground = value;
        if (becameForeground) refresh();
        else if (becameBackground) rescheduleIfSleeping();
    }
    void setPetVisible(boolean value) {
        boolean becameVisible = !petVisible && value;
        boolean becameHidden = petVisible && !value;
        petVisible = value;
        if (becameVisible) refresh();
        else if (becameHidden) rescheduleIfSleeping();
    }
    void setScreenInteractive(boolean value) {
        boolean woke = !screenInteractive && value;
        boolean slept = screenInteractive && !value;
        screenInteractive = value;
        updateScreenOffWakeLock();
        if (woke) {
            syncFailures = 0;
            refresh();
        } else if (slept) {
            rescheduleIfSleeping();
        }
    }
    // This is the voice-alert preference used by screen-off scheduling.
    // Physical Bluetooth availability is reported by NativeSurfaceServer.
    void setVoiceAlertsEnabled(boolean value) {
        voiceAlertsEnabled = value;
        updateScreenOffWakeLock();
    }
    private void updateScreenOffWakeLock() {
        long idleMs = Math.max(0L, android.os.SystemClock.elapsedRealtime() - lastActivityAt);
        boolean shouldHold = !stopped && SyncPollSchedule.shouldHoldScreenOffWakeLock(
                screenInteractive, voiceAlertsEnabled, idleMs);
        synchronized (wakeLockGuard) {
            try {
                if (shouldHold) {
                    if (screenOffWakeLock == null) {
                        android.os.PowerManager pm = (android.os.PowerManager) settings.context().getSystemService(android.content.Context.POWER_SERVICE);
                        if (pm != null) {
                            screenOffWakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "coodock:bt-screenoff-sync");
                            screenOffWakeLock.setReferenceCounted(false);
                        }
                    }
                    if (screenOffWakeLock != null) {
                        screenOffWakeLock.acquire(120_000L);
                    }
                } else if (screenOffWakeLock != null && screenOffWakeLock.isHeld()) {
                    screenOffWakeLock.release();
                }
            } catch (RuntimeException ignored) { }
        }
    }
    void syncNativeCapabilitiesNow() {
        pollNative(true);
    }
    void stop() {
        HttpURLConnection[] connections;
        synchronized (requestLock) { stopped = true; connections = active.toArray(new HttpURLConnection[0]); }
        synchronized (scheduleLock) {
            scheduleGeneration++;
            if (scheduledTick != null) {
                scheduledTick.cancel(false);
                scheduledTick = null;
            }
            forceWakePending = false;
        }
        for (HttpURLConnection connection : connections) connection.disconnect();
        if (publicRelay != null) publicRelay.close();
        executor.shutdownNow();
        outboxExecutor.shutdownNow();
        nativeExecutor.shutdownNow();
        audioAutoPlayExecutor.shutdownNow();
        updateScreenOffWakeLock();
    }
    private void submit(Runnable task) {
        if (stopped) return;
        try { executor.execute(task); }
        catch (RejectedExecutionException error) { if (!stopped) throw error; }
    }
    private void report(String status, boolean changed) {
        if (!stopped && (changed || !lastStatus.equals(status))) {
            DiagnosticLog.Result outcome = status.startsWith("已连接") || status.startsWith("对话已连接") ? DiagnosticLog.Result.OK : DiagnosticLog.Result.FAIL;
            if (outcome != lastOutcome) {
                settings.diagnostics().record(DiagnosticLog.Event.CONNECTION, DiagnosticLog.Action.SYNC, outcome);
                lastOutcome = outcome;
            }
            lastStatus = status; listener.update(status, changed);
        }
    }
    // Compare the original JSON value so numeric rounding and string coercion cannot hide an event.
    static boolean matchesEventHead(Object head, long cursor) {
        return head instanceof String && cursor >= 0 && cursor <= 9_007_199_254_740_991L
                && Long.toString(cursor).equals(head);
    }
    private void tick(boolean forced) {
        if(!currentChatScope()){stop();return;}
        if (stopped) return;
        int newReplies = 0, newFacts = 0;
        String endpoint = connectionSettings.storageKey(); boolean changed = false;
        if (endpoint.isEmpty()) { report("尚未连接 · 先填写服务器地址", false); return; }
        try {
            if (publicRelay != null) publicRelay.refreshPeer();
            boolean handshake = serverId.isEmpty();
            if (handshake) {
                JSONObject health = request("GET", "/v1/health", null);
                settings.recordChatCapabilities(connectionSettings,health);
                AppSelfUpdateGate.observeServerPayload(settings.context(), connectionSettings, health);
                if (!health.optBoolean("ok") || !"tina-mobile/1".equals(health.optString("protocol"))) throw new ProtocolException();
                String verifiedServerId = health.getString("server_id");
                if (!store.verifyEndpointIdentity(endpoint, verifiedServerId)) throw new ServerIdentityException();
                serverId = verifiedServerId;
                // A newly verified address may resolve to an existing local history.
                changed = true;
                supportsCooEvents = health.optBoolean("coo_events", false);
                supportsWorldIndex = health.optBoolean("world_index", false);
                serverMediaStreamSupported = VoiceStreamClient.isDirectChannel(connectionSettings.publicRelay, connectionSettings.cloudDock)
                        && VoiceStreamClient.supportsMediaStream(health);
                if (serverId.isEmpty()) throw new ProtocolException();
                nativeSupported = health.optBoolean("native_device_channel");
                if (!notificationServer.equals(serverId)) {
                    notificationServer = serverId;
                    // Import completion is durable metadata; cursor=0 can still be a completed empty import.
                    notificationBaselineReady = store.notificationBaselineReady(endpoint, serverId);
                    cooBaselineReady = store.cooBaselineReady(endpoint, serverId);
                }
            }
            scheduleOutbox(endpoint);
            if (!forced || handshake) pollNative(false);
            boolean more = false;
            boolean feedChanged = false;
            Object cooEventHead = null;
            java.util.List<AutoPlayCandidate> autoPlayAudioIds = null;
            for (int page = 0; page < 10 && !stopped; page++) {
                long cursor = store.cursor(endpoint, serverId);
                // Eight maximum-size, JSON-escaped records fit the 2 MiB response budget.
                JSONObject feed = request("GET", "/v1/feed?device_id=" + encode(settings.deviceId()) + "&after=" + cursor + "&limit=8", null);
                if (page == 0) AppSelfUpdateGate.observeServerPayload(settings.context(), connectionSettings, feed);
                if (!serverId.equals(feed.getString("server_id"))) throw new ProtocolException();
                JSONArray items = feed.getJSONArray("items");
                long nextCursor = feed.getLong("next_cursor");
                more = feed.getBoolean("has_more");
                if (more && (items.length() == 0 || nextCursor <= cursor)) throw new ProtocolException();
                for (int i = 0; i < items.length(); i++) {
                    if (!settings.deviceId().equals(items.getJSONObject(i).getString("device_id"))) throw new ProtocolException();
                }
                boolean applied = store.applyFeed(endpoint, serverId, items, nextCursor, !more);
                // The first event read after a handshake also selects the visible server in LocalStore.
                if (directFeed && !handshake && !cooPollRequired && cooBaselineReady
                        && page == 0 && !more && items.length() == 0 && nextCursor == cursor) {
                    cooEventHead = feed.opt("coo_event_head");
                }
                feedChanged |= applied;
                changed |= applied;
                if (notificationBaselineReady) for (int i = 0; i < items.length(); i++) {
                    JSONObject row = items.getJSONObject(i);
                    String kind = row.optString("kind");
                    if ("assistant_message".equals(kind)) {
                        newReplies++;
                        long seq = row.optLong("seq", 0L);
                        String sourceRef = row.optString("source_ref", "");
                        String text = row.optString("text", "");
                        String msgId = row.optString("id", "");
                        if (seq > cursor && !msgId.isEmpty() && sourceRef.startsWith("coo-media:")
                                && LocalStore.fileName(text) == null) {
                            if (autoPlayAudioIds == null) autoPlayAudioIds = new java.util.ArrayList<>();
                            autoPlayAudioIds.add(new AutoPlayCandidate(msgId, row.optJSONObject("auto_tts")));
                        }
                    } else if ("fact".equals(kind)) newFacts++;
                }
                if (!more) break;
            }
            if (autoPlayAudioIds != null && !autoPlayAudioIds.isEmpty()) {
                for (AutoPlayCandidate candidate : autoPlayAudioIds) {
                    enqueueAutoPlayAudio(endpoint, candidate.messageId, candidate.autoTts);
                }
            }
            // A fresh server/import first catches up silently; existing cursors resume unread deltas.
            if (!more) notificationBaselineReady = true;
            boolean cooEventError = false, cooMore = false, cooChanged = false;
            if (supportsCooEvents) {
                try {
                    for (int page = 0; page < 5 && !stopped; page++) {
                        long before = store.cooCursor(endpoint, serverId);
                        if (page == 0 && matchesEventHead(cooEventHead, before) && currentChatScope()) break;
                        JSONObject events = request("GET", "/v1/coo-events?after=" + before + "&limit=8", null);
                        if (!serverId.equals(events.getString("server_id"))) throw new ProtocolException();
                        long next = events.getLong("next_cursor"), latest = events.getLong("latest");
                        if (next < before || next > latest || (next == before && latest > before)) throw new ProtocolException();
                        JSONArray batch = events.getJSONArray("events");
                        cooMore = next < latest;
                        boolean appliedEvents = store.applyCooEvents(endpoint, serverId, batch, next, !cooMore);
                        cooChanged |= appliedEvents || batch.length() > 0;
                        changed |= appliedEvents;
                        if (cooBaselineReady && batch.length() > 0) listener.worldEvents(batch);
                        if (!cooMore) cooBaselineReady = true;
                        if (!cooMore) break;
                    }
                } catch (Exception eventFailure) { cooEventError = true; }
            }
            if (supportsWorldIndex && (lastWorldIndex == 0 || android.os.SystemClock.elapsedRealtime() - lastWorldIndex > 300_000)) {
                lastWorldIndex = android.os.SystemClock.elapsedRealtime();
                try { settings.knownWorlds(endpoint, request("GET", "/v1/worlds", null).getJSONArray("worlds")); }
                catch (Exception ignored) { /* Event and chat synchronization remain available. */ }
            }
            cooPollRequired = cooEventError || cooMore || more;
            syncFailures = 0;
            nextSyncAttempt = 0;
            int pending = store.pendingCount(endpoint);
            if (feedChanged || cooChanged || newReplies > 0 || newFacts > 0 || pending > 0 || more || cooMore) {
                lastActivityAt = android.os.SystemClock.elapsedRealtime();
            }
            String transportPrefix = connectionSettings.cloudDock
                    ? (CooDockLanDirect.isActive(connectionSettings.cloudBotId()) ? "已连接（局域网直连）" : "已连接（阿里云通道）")
                    : "已连接";
            report(cooEventError ? "对话已连接 · Coo 事件同步待恢复" : (more || cooMore) ? transportPrefix + " · 正在补齐历史" : pending > 0 ? transportPrefix + " · " + pending + " 条等待发送" + (outboxProblem.isEmpty() ? "" : " · " + outboxProblem) : transportPrefix + " · 记录已同步", changed);
        } catch (CooDockCloudClient.CloudAuthRequired error) {
            recordSyncFailure(error.getMessage(), changed);
        } catch (CooDockCloudClient.CloudOfflineException error) {
            recordSyncFailure(error.getMessage() + " · 手机原文已保留", changed);
        } catch (PublicRelayClient.Waiting error) {
            recordSyncFailure(error.getMessage() + " · 手机原文已保留", changed);
        } catch (PublicRelayClient.Failure error) {
            recordSyncFailure(error.hint() + " · 手机原文已保留", changed);
        } catch (PublicRelayClient.ResultUnknown error) {
            recordSyncFailure("中转暂未取得同步结果 · 手机原文已保留", changed);
        } catch (SyncHttpFailure error) {
            forgetServer();
            String reason = error.status == 401 || error.status == 403 ? "密钥未通过，请检查连接设置" : "服务器返回 " + error.status;
            recordSyncFailure(reason + " · 手机原文已保留", changed);
        } catch (ProtocolException error) {
            forgetServer(); recordSyncFailure("协议不匹配 · 手机原文已保留", changed);
        } catch (ServerIdentityException error) {
            forgetServer(); recordSyncFailure("服务器身份与原连接不一致 · 待发送记录已保留", changed);
        } catch (LocalStore.SourceConflictException error) {
            forgetServer(); recordSyncFailure("同步原文冲突 · 游标未推进，手机原文已保留", changed);
        } catch (Exception error) {
            recordSyncFailure("暂时离线 · " + store.pendingCount(endpoint) + " 条待发送", changed);
        } finally {
            updateScreenOffWakeLock();
            if (!stopped && (newReplies > 0 || newFacts > 0)) listener.received(newReplies, newFacts);
        }
    }
    private void enqueueAutoPlayAudio(String endpoint, String messageId, JSONObject autoTts) {
        if (stopped || messageId == null || messageId.isEmpty()) return;
        try {
            audioAutoPlayExecutor.execute(() -> {
                if (stopped || !currentChatScope()) return;
                android.content.Context ctx = settings.context();
                if (!canAutoPlayAudioNow(ctx)) return;
                try {
                    MediaStore.Item cached = store.media.get(endpoint, messageId);
                    if (cached != null && VoiceStreamClient.isRawPcmMime(cached.mime)) return; // 裸 PCM 无容器头，不再交给 MediaPlayer
                    boolean muted = settings.voiceAlertMuted();
                    boolean voiceEnabled = VoiceAlertPolicy.isVoiceEnabledForCapabilities(muted);
                    int audioMode = NativeSurfaceServer.currentAudioMode(ctx);
                    boolean btConnected = NativeSurfaceServer.isBluetoothAudioOutputConnected(ctx);
                    boolean directChannel = VoiceStreamClient.isDirectChannel(connectionSettings.publicRelay, connectionSettings.cloudDock);
                    VoiceStreamClient.StreamDecision decision = VoiceStreamClient.decideRoute(
                            serverMediaStreamSupported && directChannel, directChannel, autoTts, messageId, settings.deviceId(),
                            muted, voiceEnabled, audioMode, btConnected, true);
                    if (decision.route == VoiceStreamClient.Route.TEXT_ONLY) return;
                    if (decision.route == VoiceStreamClient.Route.STREAM_PCM) {
                        StreamOutcome outcome = streamAutoPlay(ctx, endpoint, messageId, decision);
                        if (outcome.handled) {
                            lastActivityAt = android.os.SystemClock.elapsedRealtime();
                            updateScreenOffWakeLock();
                            return;
                        }
                        if (outcome.safetyAbort) return; // 静音/通话/蓝牙断连/主动停止：硬拦截，不回退
                    }
                    MediaStore.Item item = cached;
                    if (item == null) {
                        JSONObject value = fetchLegacyMedia(messageId);
                        if (value == null) return;
                        if (!messageId.equals(value.getString("id")) || !settings.deviceId().equals(value.getString("device_id"))) return;
                        byte[] bytes = android.util.Base64.decode(value.getString("data"), android.util.Base64.DEFAULT);
                        item = store.media.put(endpoint, messageId, value.getString("mime"), bytes, value.getString("sha256"));
                    }
                    if (item == null || item.mime == null || !item.mime.startsWith("audio/")) return;
                    if (VoiceStreamClient.isRawPcmMime(item.mime)) return;
                    if (stopped || !canAutoPlayAudioNow(ctx)) return;
                    NativeBridgeOwner.enqueueAutoPlayAudio(ctx, messageId, item.file.getAbsolutePath());
                    lastActivityAt = android.os.SystemClock.elapsedRealtime();
                    updateScreenOffWakeLock();
                } catch (Exception ignored) { }
            });
        } catch (RejectedExecutionException ignored) { }
    }

    private JSONObject fetchLegacyMedia(String messageId) throws Exception {
        String path = VoiceStreamClient.buildMediaUrl(messageId, settings.deviceId());
        if (path.isEmpty()) return null;
        Exception last = null;
        for (int attempt = 1; attempt <= VoiceStreamClient.MAX_FALLBACK_ATTEMPTS; attempt++) {
            try {
                return request("GET", path, null);
            } catch (Exception error) {
                last = error;
                if (!VoiceStreamClient.shouldRetryMediaFetch(attempt)) break;
                long delay = VoiceStreamClient.fallbackDelayMs(attempt);
                if (delay > 0L) Thread.sleep(delay);
            }
        }
        if (last != null) throw last;
        return null;
    }

    private boolean streamGateAbort(android.content.Context ctx, boolean btWasConnected) {
        boolean muted = settings.voiceAlertMuted();
        boolean btLost = btWasConnected && !NativeSurfaceServer.isBluetoothAudioOutputConnected(ctx);
        return VoiceStreamClient.shouldAbortForInterrupt(
                muted, VoiceAlertPolicy.isVoiceEnabledForCapabilities(muted),
                NativeSurfaceServer.currentAudioMode(ctx), btLost);
    }

    private static byte[] readBounded(InputStream input, int limit) throws Exception {
        if (input == null) return null;
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192]; int count;
            while ((count = in.read(buffer)) >= 0) {
                if (count == 0) continue;
                if (out.size() + count > limit) return null;
                out.write(buffer, 0, count);
            }
            return out.toByteArray();
        }
    }

    /**
     * v87 streaming TTS pull: GET /v1/media/stream with Bearer, branch on Content-Type.
     *  - audio/L16 -> align pcm_s16le chunks (2-byte carry) and feed AudioTrack via NativeBridgeOwner
     *  - audio/mp4 (+ X-TTS-Stream: fallback) -> write MediaStore and enqueue the existing whole-file MediaPlayer path
     *  - non-200 / timeout / disconnect / read error -> handled=false so caller falls back to GET /v1/media
     *  - safety gate abort -> handled=true, safetyAbort=true (never fall back)
     */
    private StreamOutcome streamAutoPlay(android.content.Context ctx, String endpoint, String messageId, VoiceStreamClient.StreamDecision decision) {
        HttpURLConnection conn = null;
        String streamId = null;
        boolean streamStarted = false;
        try {
            conn = CooHttp.openMediaStream(connectionSettings, decision.streamUrl, 3000, 8000);
            synchronized (requestLock) {
                if (stopped) { conn.disconnect(); return new StreamOutcome(true, true); }
                active.add(conn);
            }
            int status = conn.getResponseCode();
            String contentType = conn.getContentType();
            String streamHeader = conn.getHeaderField("X-TTS-Stream");
            String audioFormat = conn.getHeaderField("X-Audio-Format");
            VoiceStreamClient.Route branch = VoiceStreamClient.classifyStreamResponse(status, contentType, streamHeader, audioFormat);
            if (branch == VoiceStreamClient.Route.STREAM_MP4_FALLBACK) {
                byte[] m4a = readBounded(conn.getInputStream(), MediaStore.LIMIT);
                if (m4a == null || m4a.length == 0) return new StreamOutcome(false, false);
                MediaStore.Item item = store.media.put(endpoint, messageId, VoiceStreamClient.MP4_MIME, m4a, null);
                if (item == null) return new StreamOutcome(false, false);
                NativeBridgeOwner.enqueueAutoPlayAudio(ctx, messageId, item.file.getAbsolutePath());
                return new StreamOutcome(true, false);
            }
            if (branch != VoiceStreamClient.Route.STREAM_PCM) return new StreamOutcome(false, false);
            int sampleRate = VoiceStreamClient.parseSampleRate(contentType,
                    VoiceStreamClient.headerSampleRate(conn.getHeaderField("X-Audio-Sample-Rate")));
            int channels = VoiceStreamClient.parseChannels(contentType,
                    VoiceStreamClient.headerChannels(conn.getHeaderField("X-Audio-Channels")));
            JSONObject started = NativeBridgeOwner.beginStreamAudio(ctx, messageId + ":stream", sampleRate, channels);
            if (started == null || !started.optBoolean("ok", false)) {
                if (started != null && "succeeded".equals(started.optString("state"))) return new StreamOutcome(true, false);
                return new StreamOutcome(false, false);
            }
            streamId = started.optString("stream_id", "");
            if (streamId.isEmpty()) return new StreamOutcome(false, false);
            streamStarted = true;
            boolean btAtStart = NativeSurfaceServer.isBluetoothAudioOutputConnected(ctx);
            ByteArrayOutputStream collected = new ByteArrayOutputStream();
            byte[] carry = null;
            byte[] buffer = new byte[4096];
            boolean completed = false;
            boolean safetyAbort = false;
            try (InputStream input = conn.getInputStream()) {
                while (true) {
                    int count = input.read(buffer);
                    if (count < 0) { completed = true; break; }
                    if (count == 0) continue;
                    if (stopped || !currentChatScope() || streamGateAbort(ctx, btAtStart)) { safetyAbort = true; break; }
                    if (count > MediaStore.LIMIT - collected.size()) { break; }
                    VoiceStreamClient.AlignmentResult aligned = VoiceStreamClient.alignPcm16Chunks(carry, java.util.Arrays.copyOf(buffer, count));
                    carry = aligned.remainder;
                    if (aligned.aligned.length > 0) {
                        collected.write(aligned.aligned, 0, aligned.aligned.length);
                        if (!NativeBridgeOwner.writeStreamAudio(streamId, aligned.aligned)) { safetyAbort = true; break; }
                    }
                    if (streamGateAbort(ctx, btAtStart)) { safetyAbort = true; break; }
                }
            } catch (Exception readError) {
                completed = false;
            }
            if (completed) {
                byte[] pcm = collected.toByteArray();
                String expectedSha = conn.getHeaderField("X-Media-SHA256");
                try {
                    if (pcm.length >= 2 && VoiceStreamClient.sha256Matches(pcm, expectedSha)) {
                        store.media.put(endpoint, messageId, VoiceStreamClient.PCM_CACHE_MIME, pcm, null);
                    }
                } catch (Exception ignored) { }
                NativeBridgeOwner.endStreamAudio(streamId, true);
                return new StreamOutcome(true, false);
            }
            NativeBridgeOwner.endStreamAudio(streamId, false);
            streamStarted = false;
            if (safetyAbort) return new StreamOutcome(true, true);
            return new StreamOutcome(false, false);
        } catch (Exception failure) {
            if (streamStarted && streamId != null) {
                try { NativeBridgeOwner.endStreamAudio(streamId, false); } catch (Exception ignored) { }
            }
            return new StreamOutcome(false, false);
        } finally {
            if (conn != null) {
                synchronized (requestLock) { active.remove(conn); }
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }

    private static final class AutoPlayCandidate {
        final String messageId;
        final JSONObject autoTts;
        AutoPlayCandidate(String messageId, JSONObject autoTts) {
            this.messageId = messageId;
            this.autoTts = autoTts;
        }
    }

    private static final class StreamOutcome {
        final boolean handled;
        final boolean safetyAbort;
        StreamOutcome(boolean handled, boolean safetyAbort) {
            this.handled = handled;
            this.safetyAbort = safetyAbort;
        }
    }
    private boolean canAutoPlayAudioNow(android.content.Context ctx) {
        if (settings.voiceAlertMuted()) return false;
        boolean btConnected = NativeSurfaceServer.isBluetoothAudioOutputConnected(ctx);
        android.media.AudioManager am = (android.media.AudioManager) ctx.getSystemService(android.content.Context.AUDIO_SERVICE);
        int mode = am == null ? VoiceAlertPolicy.MODE_NORMAL : am.getMode();
        return VoiceAlertPolicy.evaluateAutoPlayGate(false, mode, btConnected, true).allowSpeak;
    }
    private void recordSyncFailure(String statusText, boolean changed) {
        cooPollRequired = true;
        syncFailures = Math.min(6, syncFailures + 1);
        long delayMs = Math.min(60_000L, 2_000L << Math.max(0, syncFailures - 1));
        nextSyncAttempt = android.os.SystemClock.elapsedRealtime() + delayMs;
        report(statusText, changed);
    }
    /** Keep the outbox ordered, but never let a stalled upload hold up the incoming feed. */
    private void scheduleOutbox(String endpoint) {
        if (stopped || (store.pendingCount(endpoint) == 0 && !(supportsCooEvents && store.hasPendingPetTouches(endpoint))) || android.os.SystemClock.elapsedRealtime() < nextOutboxAttempt
                || !outboxRunning.compareAndSet(false, true)) return;
        try { outboxExecutor.execute(() -> drainOutbox(endpoint)); }
        catch (RejectedExecutionException error) { outboxRunning.set(false); if (!stopped) throw error; }
    }
    private void drainOutbox(String endpoint) {
        boolean failed = false;
        try {
            for (LocalStore.Entry message : store.pending(endpoint)) {
                if (stopped||!currentChatScope()) return;
                try {
                    if (supportsCooEvents) drainPetTouches(endpoint, message.createdAt);
                } catch (Exception error) {
                    outboxProblem = "互动同步暂未成功，原记录已保留";
                    failed = true; break;
                }
                try {
                    JSONObject input = new JSONObject().put("id", message.id).put("device_id", settings.deviceId()).put("text", message.text).put("created_at", message.createdAt);
                    MediaStore.Item media = store.media.get(endpoint, message.id);
                    if (message.source != null && message.source.startsWith("coo-media:") && media == null) throw new IllegalStateException("MEDIA_FILE_MISSING");
                    if (media != null) {
                        byte[] bytes = java.nio.file.Files.readAllBytes(media.file.toPath());
                        if (!media.sha.equals(MediaStore.digest(bytes))) throw new IllegalStateException("MEDIA_FILE_CORRUPT");
                        input.put("mime", media.mime).put("sha256", media.sha).put("data", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP));
                        String fileName = LocalStore.fileName(message.text);
                        if (fileName != null) input.put("file_name", fileName);
                    }
                    final boolean newFileType = media != null && !MediaStore.legacy(media.mime);
                    JSONObject receipt;
                    try { receipt = request("POST", media == null ? "/v1/messages" : "/v1/media", input); }
                    catch (SyncHttpFailure error) {
                        // An older World refuses general files permanently; do not let one file hold back the queue.
                        if (newFileType && (error.status == 400 || error.status == 413 || error.status == 415)) { store.setState(endpoint, message.id, "rejected"); continue; }
                        throw error;
                    }
                    if (!message.id.equals(receipt.getString("id"))) throw new ProtocolException();
                    String state = receipt.getString("state");
                    if (!"accepted".equals(state) && !"delivered".equals(state)) throw new ProtocolException();
                    store.setState(endpoint, message.id, state);
                } catch (PublicRelayClient.ResultUnknown error) {
                    // Keep the original; this action may already have happened on the computer.
                    store.setState(endpoint, message.id, "delivery_unknown");
                } catch (PublicRelayClient.Failure error) {
                    if (error.status == 409) { store.setState(endpoint, message.id, "conflict"); continue; }
                    if (error.status == 400 || error.status == 413 || error.status == 415 || "unsupported_trial_media".equals(error.code)) {
                        store.setState(endpoint, message.id, "rejected"); continue;
                    }
                    outboxProblem = error.hint();
                    failed = true; break;
                } catch (PublicRelayClient.Waiting error) {
                    outboxProblem = error.getMessage();
                    failed = true; break;
                } catch (SyncHttpFailure error) {
                    if (error.status == 409) { store.setState(endpoint, message.id, "conflict"); continue; }
                    String terminal=error.terminalState();if(terminal!=null){store.setState(endpoint,message.id,terminal);continue;}
                    outboxProblem = error.status == 401 || error.status == 403 ? "发送密钥未通过" : "发送暂未成功，稍后重试";
                    failed = true; break;
                } catch (Exception error) {
                    String detail = error.getMessage();
                    outboxProblem = "MEDIA_FILE_MISSING".equals(detail) ? "待发送媒体文件缺失"
                            : "MEDIA_FILE_CORRUPT".equals(detail) ? "待发送媒体文件校验失败" : "发送暂未成功，稍后重试";
                    failed = true; break;
                }
            }
            if (!failed && supportsCooEvents) {
                try { drainPetTouches(endpoint, null); }
                catch (Exception error) { outboxProblem = "互动同步暂未成功，原记录已保留"; failed = true; }
            }
        } finally {
            if (failed) {
                outboxFailures = Math.min(outboxFailures + 1, 6);
                long delay = Math.min(30_000L, 1000L << (outboxFailures - 1));
                nextOutboxAttempt = android.os.SystemClock.elapsedRealtime() + delay;
            } else { outboxFailures = 0; nextOutboxAttempt = 0; outboxProblem = ""; }
            outboxRunning.set(false);
            if (!stopped) refresh();
        }
    }
    /** Send saved interactions before any later message grants a model wake. */
    private void drainPetTouches(String endpoint, String through) throws Exception {
        long watermark = store.petTouchWatermark(endpoint);
        while (!stopped && currentChatScope()) {
            java.util.List<JSONObject> touches = store.pendingPetTouches(endpoint, through, watermark);
            if (touches.isEmpty()) return;
            for (JSONObject touch : touches) {
                if (stopped || !currentChatScope()) throw new InterruptedException();
                touch.put("device_id", settings.deviceId());
                JSONObject receipt = request("POST", "/v1/pet/touch", touch);
                if (!touch.getString("id").equals(receipt.getString("id"))) throw new ProtocolException();
                store.petTouchAccepted(endpoint, touch.getString("id"));
            }
        }
    }
    void readSource(String id, SourceListener result) {
        if (stopped) return;
        submit(() -> {
            try { result.result(request("GET", "/v1/source?id=" + encode(id), null).toString(2)); }
            catch (Exception error) { result.result("暂时无法读取服务器来源。手机中已保存的正文仍可阅读；未把失败称为没有来源。"); }
        });
    }
    void readMedia(String id, MediaListener result) {
        if (stopped) { result.result(null,"同步尚未运行"); return; }
        submit(() -> {
            try {
                MediaStore.Item item = store.media.get(connectionSettings.storageKey(),id);
                if (item == null) {
                    JSONObject value = request("GET", "/v1/media?id=" + encode(id) + "&device_id=" + encode(settings.deviceId()), null);
                    if (!id.equals(value.getString("id")) || !settings.deviceId().equals(value.getString("device_id"))) throw new ProtocolException();
                    byte[] bytes = android.util.Base64.decode(value.getString("data"),android.util.Base64.DEFAULT);
                    item = store.media.put(connectionSettings.storageKey(),id,value.getString("mime"),bytes,value.getString("sha256"));
                }
                result.result(item,null);
            } catch (PublicRelayClient.Failure error) { result.result(null, error.hint()); }
            catch (Exception error) { result.result(null,"媒体未取到，请检查连接后重试"); }
        });
    }
    private volatile boolean nativeSupported;
    private final SyncPollSchedule.NativeDispatch nativeDispatch = new SyncPollSchedule.NativeDispatch();

    private void forgetServer() {
        nativeSupported = false;
        serverId = "";
    }

    private void pollNative(boolean urgent) {
        if (!nativeSupported || stopped || connectionSettings.publicRelay || connectionSettings.cloudDock
                || !nativeDispatch.begin(urgent)) return;
        try {
            nativeExecutor.execute(() -> {
                do {
                    try {
                        if (nativeSupported && !stopped) NativeBridgeOwner.poll(settings.context(), connectionSettings);
                    } catch (Exception ignored) { /* A later snapshot can retry. */ }
                } while (nativeDispatch.finish(nativeSupported && !stopped));
            });
        } catch (RejectedExecutionException error) {
            nativeDispatch.finish(false);
            if (!stopped) throw error;
        }
    }
    private JSONObject request(String method, String path, JSONObject body) throws Exception {
        if (connectionSettings.cloudDock) return CooDockCloudClient.requestJson(settings.context(), connectionSettings, method, path, body);
        if (publicRelay != null) return publicRelay.request(method, path, body);
        return requestWithLanFallback(method, path, body, Settings.isLanReachable());
    }
    private JSONObject requestWithLanFallback(String method, String path, JSONObject body, boolean canFallbackToWan) throws Exception {
        if (stopped||!currentChatScope()) throw new InterruptedException();
        long started = android.os.SystemClock.elapsedRealtime();
        DiagnosticLog.Action action = DiagnosticLog.route(path);
        boolean requestEventHead = directFeed && "GET".equals(method) && path.startsWith("/v1/feed?");
        HttpURLConnection connection = CooHttp.open(connectionSettings, path);
        synchronized (requestLock) {
            if (stopped) { connection.disconnect(); throw new InterruptedException(); }
            active.add(connection);
        }
        try {
            connection.setRequestMethod(method); connection.setConnectTimeout(canFallbackToWan ? 2500 : 8000); connection.setReadTimeout(12000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Authorization", "Bearer " + connectionSettings.token());
            connection.setRequestProperty("Accept", "application/json");
            if (requestEventHead) connection.setRequestProperty("X-CooDock-Event-Head", "1");
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true); connection.setFixedLengthStreamingMode(bytes.length);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (java.io.OutputStream output = connection.getOutputStream()) { output.write(bytes); }
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                settings.diagnostics().record(DiagnosticLog.Event.REQUEST, action, DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.HTTP_STATUS, status, true);
                throw SyncHttpFailure.read(status,connection.getErrorStream());
            }
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream buffer = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[8192]; int size;
                while ((size = input.read(chunk)) >= 0) {
                    if (stopped) throw new InterruptedException();
                    int limit = path.startsWith("/v1/media?") ? 12_582_912 : path.startsWith("/v1/coo-events?") ? 16_777_216 : 2_097_152;
                    if (buffer.size() + size > limit) throw new ProtocolException();
                    buffer.write(chunk, 0, size);
                }
                JSONObject decoded = new JSONObject(buffer.toString(StandardCharsets.UTF_8.name()));
                if ("POST".equals(method) && action != DiagnosticLog.Action.CAMERA && action != DiagnosticLog.Action.SCREEN)
                    settings.diagnostics().record(DiagnosticLog.Event.REQUEST, action, DiagnosticLog.Result.OK, DiagnosticLog.Metric.MILLISECONDS, android.os.SystemClock.elapsedRealtime() - started, false);
                return decoded;
            }
        } catch (SyncHttpFailure | InterruptedException error) { throw error;
        } catch (Exception error) {
            if (canFallbackToWan && Settings.isLanReachable() && !PrivateConversationScope.isPrivate(connectionSettings.endpoint)) {
                // Immediately switch from LAN back to domain/WAN and resume without dropping the request!
                if (requestEventHead) cooPollRequired = true;
                Settings.setLanReachable(false);
                synchronized (requestLock) { active.remove(connection); }
                connection.disconnect();
                return requestWithLanFallback(method, path, body, false);
            }
            int code = error instanceof java.net.SocketTimeoutException ? 1 : error instanceof java.net.UnknownHostException ? 2
                    : error instanceof java.net.ConnectException ? 3 : error instanceof org.json.JSONException ? 4 : 0;
            settings.diagnostics().record(DiagnosticLog.Event.REQUEST, action, DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.ERROR_CODE, code, true);
            throw error;
        } finally {
            synchronized (requestLock) { active.remove(connection); }
            connection.disconnect();
        }
    }
    private static String encode(String s) {
        try { return URLEncoder.encode(s, "UTF-8"); }
        catch (java.io.UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }
    private static final class ProtocolException extends Exception {}
    private static final class ServerIdentityException extends Exception {}
}
