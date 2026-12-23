package net.tina.mobile;

import android.content.Context;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.function.IntConsumer;

/** Loopback renderer bridge: Coo's figure scripts and assets execute on the phone. */
final class PetLocalServer implements AutoCloseable {
    private static final int MAX = 16 * 1024 * 1024;
    private final Settings.Connection connection;
    private final Settings settings;
    private final PublicRelayClient relay;
    private final Semaphore relayResources = new Semaphore(2, true);
    private final Object discoveryLock = new Object();
    private volatile boolean relayDiscovered;
    private volatile IntConsumer failureListener = code -> {};
    private volatile java.util.function.Consumer<JSONObject> figureListener = event -> {};
    private volatile String expectedFigure = "";
    private final File cache;
    private final PetAssetCache assetCache;
    private final PetDiskTransfer diskTransfer;
    private final Semaphore downloads = new Semaphore(2, true);
    private final PetResourceBackoff resourceBackoff = new PetResourceBackoff();
    private final ConcurrentHashMap<String, Object> fallbackFetchLocks = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> fallbackCheckedAt = new ConcurrentHashMap<>();
    private volatile long fallbackInvalidatedAt;
    private volatile String shenshenRevision;
    private volatile String shenshenFigure;
    private long shenshenCheckedAt = -1;
    private volatile String trackedFigureId = "";
    private volatile String trackedFigureHash = "";
    private long trackedFigureCheckedAt = -1;
    private final ServerSocket server;
    private final ExecutorService workers = Executors.newCachedThreadPool();
    // WebView callbacks arrive on Android's main thread; socket writes must not.
    // One sender also keeps pet commands in the order in which they were received.
    private final ExecutorService outbound = Executors.newSingleThreadExecutor();
    private final java.util.concurrent.ScheduledExecutorService preferences = Executors.newSingleThreadScheduledExecutor();
    private final List<Socket> sockets = new CopyOnWriteArrayList<>();
    private static final class Viewer {
        final Socket socket;
        final OutputStream output;
        final boolean icon;
        Viewer(Socket socket, OutputStream output, boolean icon) { this.socket = socket; this.output = output; this.icon = icon; }
    }
    private final List<Viewer> viewers = new CopyOnWriteArrayList<>();
    private final String nonce;
    private final String keyboardScript;
    private final String bubbleControlsScript;
    private final String readyBudgetScript;
    private final String audioGuardScript;
    private java.util.concurrent.ScheduledFuture<?> prefsTask;
    private final PetPrefsBroadcastCoordinator prefsCoordinator = new PetPrefsBroadcastCoordinator(
            outbound,
            payload -> {
                final Viewer[] snapshot = viewers.toArray(new Viewer[0]);
                return () -> broadcastPrefsFrame(snapshot, payload);
            },
            () -> !viewers.isEmpty(),
            new PetPrefsBroadcastCoordinator.PollScheduler() {
                @Override public boolean schedule(long generation, long delayMs) {
                    return schedulePreferencesPollLocked(generation, delayMs);
                }
                @Override public void cancel() {
                    cancelPreferencesPollLocked();
                }
            });
    private final java.util.function.Consumer<String> onTouch;
    private final java.util.function.Consumer<JSONObject> onLayout;
    private final java.util.function.Consumer<String> onAction;
    private final java.util.function.Consumer<JSONObject> onLook;
    private final java.util.function.Consumer<JSONObject> onIconLayout;
    private volatile boolean closed;
    private volatile long lastSnapshotAt = -1;

    PetLocalServer(Context context, Settings.Connection connection, java.util.function.Consumer<String> onTouch) throws Exception {
        this(context, connection, onTouch, layout -> {}, action -> {});
    }
    PetLocalServer(Context context, Settings.Connection connection, java.util.function.Consumer<String> onTouch, java.util.function.Consumer<JSONObject> onLayout, java.util.function.Consumer<String> onAction) throws Exception {
        this(context, connection, onTouch, onLayout, onAction, look -> {});
    }
    PetLocalServer(Context context, Settings.Connection connection, java.util.function.Consumer<String> onTouch, java.util.function.Consumer<JSONObject> onLayout, java.util.function.Consumer<String> onAction, java.util.function.Consumer<JSONObject> onLook) throws Exception {
        this(context, connection, onTouch, onLayout, onAction, onLook, layout -> {});
    }
    PetLocalServer(Context context, Settings.Connection connection, java.util.function.Consumer<String> onTouch, java.util.function.Consumer<JSONObject> onLayout, java.util.function.Consumer<String> onAction, java.util.function.Consumer<JSONObject> onLook, java.util.function.Consumer<JSONObject> onIconLayout) throws Exception {
        this.connection = connection;
        this.settings = new Settings(context.getApplicationContext());
        this.relay = connection.publicRelay ? new PublicRelayClient(settings, connection) : null;
        this.onTouch = onTouch;
        this.onLayout = onLayout;
        this.onAction = onAction;
        this.onLook = onLook;
        this.onIconLayout = onIconLayout;
        try (InputStream in = context.getAssets().open("pet-ready-budget.js")) {
            readyBudgetScript = new String(readBounded(in, MAX), StandardCharsets.UTF_8);
        }
        try (InputStream in = context.getAssets().open("pet-keyboard.mjs"); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096]; int count;
            while ((count = in.read(buffer)) != -1) bytes.write(buffer, 0, count);
            keyboardScript = bytes.toString(StandardCharsets.UTF_8.name());
        }
        try (InputStream in = context.getAssets().open("pet-bubble-controls.js"); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] block = new byte[4096]; int count;
            while ((count = in.read(block)) != -1) bytes.write(block, 0, count);
            bubbleControlsScript = bytes.toString(StandardCharsets.UTF_8.name());
        }
        try (InputStream in = context.getAssets().open("pet-audio-guard.js")) {
            audioGuardScript = new String(readBounded(in, MAX), StandardCharsets.UTF_8);
        }
        byte[] random = new byte[24]; new SecureRandom().nextBytes(random);
        nonce = Base64.encodeToString(random, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        cache = new File(context.getFilesDir(), "coo-pet-" + hash(connection.endpoint));
        if (!cache.isDirectory() && !cache.mkdirs()) throw new IllegalStateException("PET_CACHE_UNAVAILABLE");
        assetCache = new PetAssetCache(cache, MAX);
        // Public relay & cloud profiles share one endpoint; never share their partials.
        String transferScope = connection.cloudDock ? ("cloud:" + connection.cloudBotId()) : connection.token();
        diskTransfer = new PetDiskTransfer(new File(cache, "transfers-" + hash(transferScope)));
        server = new ServerSocket(0, 12, InetAddress.getByName("127.0.0.1"));
        workers.execute(() -> {
            while (!closed) try {
                Socket socket = server.accept(); socket.setSoTimeout(15000); sockets.add(socket);
                workers.execute(() -> handle(socket));
            } catch (Exception error) { if (!closed) break; }
        });
        schedulePreferencesPoll(30_000L);
    }
    String url() { return "http://127.0.0.1:" + server.getLocalPort() + "/pet?nonce=" + nonce; }
    String iconUrl() { return url() + "&icon=1"; }
    boolean resourceLoading() { return diskTransfer.progressing(); }
    long resourceBytes() { return diskTransfer.transferred; }
    void setFailureListener(IntConsumer listener) { failureListener = listener == null ? code -> {} : listener; }
    void setFigureListener(java.util.function.Consumer<JSONObject> listener) { figureListener = listener == null ? event -> {} : listener; }
    void setFigureReady(boolean ready) { prefsCoordinator.setFigureReady(ready); }
    void refreshPrefsNow() { prefsCoordinator.refreshNow(); }
    static long computePrefsPollIntervalMs(boolean figureReady, int unchangedStreak) {
        return PetPrefsBroadcastCoordinator.computePollIntervalMs(figureReady, unchangedStreak);
    }
    private void schedulePreferencesPoll(long delayMs) {
        prefsCoordinator.schedulePoll(delayMs);
    }
    private boolean schedulePreferencesPollLocked(long gen, long delayMs) {
        if (closed) return false;
        if (prefsTask != null) {
            prefsTask.cancel(false);
            prefsTask = null;
        }
        try {
            prefsTask = preferences.schedule(() -> pollPreferencesTick(gen), Math.max(0L, delayMs), java.util.concurrent.TimeUnit.MILLISECONDS);
            return true;
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            return false;
        }
    }
    private void cancelPreferencesPollLocked() {
        if (prefsTask != null) {
            prefsTask.cancel(false);
            prefsTask = null;
        }
    }
    private void pollPreferencesTick(long gen) {
        PetPrefsBroadcastCoordinator.PollAttempt attempt = prefsCoordinator.beginPoll(gen);
        if (attempt == null) return;
        String signature = null;
        String payloadJson = null;
        boolean fetchSucceeded = false;
        if (!viewers.isEmpty()) {
            try {
                StateSnapshot snapshot = fetchStateSnapshot();
                snapshot.json.put("t", "prefs");
                signature = snapshot.signature;
                payloadJson = snapshot.json.toString();
                fetchSucceeded = true;
            } catch (Exception ignored) {
                fetchSucceeded = false;
            }
        }
        prefsCoordinator.finishPollAndPublish(attempt, fetchSucceeded, signature, payloadJson);
    }
    void setSuspended(boolean value) {
        long elapsed = lastSnapshotAt < 0 ? -1L : (android.os.SystemClock.elapsedRealtime() - lastSnapshotAt);
        prefsCoordinator.setSuspended(value, elapsed);
    }
    void invalidateCache() {
        diskTransfer.clearChecked();
        fallbackCheckedAt.clear();
        fallbackInvalidatedAt = System.currentTimeMillis();
        synchronized (this) {
            shenshenCheckedAt = -1;
            shenshenRevision = null;
            trackedFigureCheckedAt = -1;
        }
        prefsCoordinator.invalidateCache();
    }

    private void recordFailure(Exception error) {
        if (closed || error instanceof InterruptedException) return;
        int code = 3; // Resource absent/unavailable; no URL or content is logged.
        if (error instanceof PublicRelayClient.Failure) {
            PublicRelayClient.Failure failure = (PublicRelayClient.Failure) error;
            int status = failure.status;
            code = status == 401 || status == 403 ? 2 : status == 413 ? 4 : status == 429 ? 1 : 3;
            settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.PET,
                    DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.HTTP_STATUS, status, true);
            settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.PET,
                    DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.ERROR_PHASE, failure.phase, true);
        } else if (error instanceof PublicRelayClient.Waiting || error instanceof PublicRelayClient.ResultUnknown
                || error instanceof java.net.SocketTimeoutException) code = 1;
        else if ("PET_RESOURCE_TOO_LARGE".equals(error.getMessage())) code = 4;
        settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.PET,
                DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.ERROR_CODE, code, true);
        try { failureListener.accept(code); } catch (RuntimeException ignored) { }
    }

    private void discoverRelay() throws Exception {
        if (relayDiscovered) return;
        synchronized (discoveryLock) {
            if (!relayDiscovered) { relay.discover(); relayDiscovered = true; }
        }
    }

    /** Use the selected figure's own published preview instead of screen-capturing its WebGL canvas. */
    byte[] figureThumbnail(JSONObject skin) throws Exception {
        String selected = skin.optString("figure", "coo");
        JSONArray packs = new JSONArray(new String(resource("/api/figures").bytes, StandardCharsets.UTF_8));
        for (int p = 0; p < packs.length(); p++) {
            JSONObject pack = packs.optJSONObject(p);
            if (pack == null || !selected.equals(pack.optString("id"))) continue;
            String base = pack.optString("base", "");
            if (!(base.startsWith("/web/") || base.startsWith("/packs/")) || !base.endsWith("/")) return null;
            String thumbnail = pack.optString("thumb", "");
            String[] choices = skin.optString("scheme", "").split("-");
            JSONArray axes = pack.optJSONArray("axes");
            if (axes != null) for (int i = 0; i < axes.length() && i < choices.length; i++) {
                JSONObject axis = axes.optJSONObject(i);
                JSONArray options = axis == null ? null : axis.optJSONArray("options");
                if (options == null) continue;
                for (int j = 0; j < options.length(); j++) {
                    JSONObject option = options.optJSONObject(j);
                    if (option == null || !choices[i].equals(option.optString("id"))) continue;
                    String optionThumb = option.optString("thumb", "");
                    // A non-default outfit is more representative than the default outfit's thumbnail.
                    if (!optionThumb.isEmpty() && (i == 0 || j != 0)) thumbnail = optionThumb;
                    break;
                }
            }
            if (thumbnail.isEmpty() || thumbnail.startsWith("/") || thumbnail.contains("\\") ||
                    java.util.Arrays.asList(thumbnail.split("/")).contains("..") || thumbnail.contains("?")) return null;
            return resource(base + thumbnail).smallBytes();
        }
        return null;
    }

    private void handle(Socket socket) {
        boolean upgraded = false;
        try {
            InputStream in = socket.getInputStream(); OutputStream out = socket.getOutputStream();
            String line = line(in, 8192); if (line == null) return;
            String[] parts = line.split(" "); if (parts.length != 3 || !"GET".equals(parts[0])) { response(out, 405, "text/plain", new byte[0], ""); return; }
            String host = "", origin = "", cookie = "", key = "", upgrade = "", range = "", ifNoneMatch = ""; int total = 0;
            while ((line = line(in, 8192)) != null && !line.isEmpty()) {
                total += line.length(); if (total > 32768) return;
                int colon = line.indexOf(':'); if (colon < 0) continue;
                String name = line.substring(0, colon).trim().toLowerCase(java.util.Locale.ROOT), value = line.substring(colon + 1).trim();
                switch (name) { case "host": host = value; break; case "origin": origin = value; break; case "cookie": cookie = value; break; case "sec-websocket-key": key = value; break; case "upgrade": upgrade = value; break; case "range": range = value; break; case "if-none-match": ifNoneMatch = value; break; }
            }
            String local = "127.0.0.1:" + server.getLocalPort();
            if (!host.equals(local)) { response(out, 403, "text/plain", new byte[0], ""); return; }
            String raw = parts[1], encodedPath = raw.split("\\?", 2)[0];
            String path = URLDecoder.decode(encodedPath.replace("+", "%2B"), "UTF-8");
            if (!path.startsWith("/") || path.contains("\\") || path.contains("\0") || java.util.Arrays.asList(path.split("/")).contains("..")) { response(out, 404, "text/plain", new byte[0], ""); return; }
            boolean initial = path.equals("/pet") && (raw.equals("/pet?nonce=" + nonce) || raw.equals("/pet?nonce=" + nonce + "&icon=1"));
            boolean authenticated = initial || java.util.Arrays.asList(cookie.split(";\\s*")).contains("pet_session=" + nonce);
            boolean publicAsset = PetAssetHttpHeaders.isPublicAsset(path);
            if (!authenticated && !publicAsset) { response(out, 403, "text/plain", new byte[0], ""); return; }
            if (path.equals("/phone-load-state")) {
                response(out, 200, "application/json", new JSONObject().put("active", resourceLoading())
                        .put("bytes", diskTransfer.transferred).toString().getBytes(StandardCharsets.UTF_8), ""); return;
            }
            if (path.equals("/web/phone-audio-guard.js")) {
                serveStaticJs(out, path, origin, ifNoneMatch, audioGuardScript); return;
            }
            if (path.equals("/socket")) {
                if (!authenticated || !origin.equals("http://" + local) || !"websocket".equalsIgnoreCase(upgrade) || key.isEmpty()) { response(out, 403, "text/plain", new byte[0], ""); return; }
                boolean icon = java.util.Arrays.asList(raw.substring(raw.indexOf('?') + 1).split("&")).contains("phoneIcon=1");
                // Fetch remote state while this is still HTTP. A slow or failed
                // request must not turn an upgraded WebSocket into HTTP 503.
                PetPrefsBroadcastCoordinator.InitToken initToken = prefsCoordinator.beginConnect();
                StateSnapshot initSnapshot = fetchStateSnapshot();
                initSnapshot.json.put("t", "init");
                socket.setSoTimeout(0); upgraded = true; websocket(socket, in, out, key, icon, initSnapshot, initToken); return;
            }
            if (!(path.equals("/pet") || path.equals("/figure-frame") || path.equals("/api/state") || path.equals("/api/figures") || path.equals("/api/avatar") || path.startsWith("/web/") || path.startsWith("/packs/"))) { response(out, 404, "text/plain", new byte[0], ""); return; }
            Resource resource = resource(path);
            boolean cacheableAsset = PetAssetHttpHeaders.isCacheableAsset(path);
            if (resource.file != null && !path.equals("/web/pet-app.js") && !path.equals("/web/body-host.js")) {
                boolean packAsset = path.startsWith("/packs/");
                String headers = packAsset ? "Content-Security-Policy: sandbox allow-scripts; default-src 'none'\r\n" : "";
                if (cacheableAsset) {
                    String etag = (resource.revision != null && !resource.revision.isEmpty())
                            ? ("\"" + resource.revision.substring(0, Math.min(16, resource.revision.length())) + "\"")
                            : ("\"" + resource.file.length() + "-" + resource.file.lastModified() + "\"");
                    headers += publicAssetHeaders(path, origin, etag);
                    if (range.isEmpty() && etagMatches(ifNoneMatch, etag)) { notModifiedResponse(out, headers); return; }
                } else if (publicAsset) {
                    headers += publicAssetHeaders(path, origin, "");
                }
                fileResponse(out, resource, headers, range); return;
            }
            byte[] bytes = resource.smallBytes();
            if (path.equals("/web/body-host.js")) {
                // Phone-local transport adaptation only. The host World and its
                // methods are untouched. Progress extends waiting; stalls do not.
                String js = new String(bytes, StandardCharsets.UTF_8);
                String original = "const timer = setTimeout(() => fail(new Error(t('figure.notReady', { seconds: READY_MS / 1000 }))), READY_MS);";
                if (js.contains(original)) {
                    js = js.replace(original, "const timer = phoneReadyTimeout(() => fail(new Error(t('figure.notReady', { seconds: 90 }))));");
                    js += "\n" + readyBudgetScript;
                    bytes = js.getBytes(StandardCharsets.UTF_8);
                }
            }
            String extra = initial ? "Set-Cookie: pet_session=" + nonce + "; HttpOnly; SameSite=Strict; Path=/\r\n" : "";
            if (path.equals("/pet")) {
                String rawHtml = new String(bytes, StandardCharsets.UTF_8);
                String guardHead = "<script src=\"/web/phone-audio-guard.js\"></script><style>html,body,body.tab{background:transparent!important;background-image:none!important}.floor,.stage-mode,.wall-glow,.wall-lens{display:none!important}#figureLayer{opacity:var(--phone-pet-alpha,1)!important}.bubble:not(.fading){opacity:var(--phone-bubble-alpha,1)!important}.bubble:not(.status){max-height:25vh!important;overflow-y:auto!important;overflow-wrap:anywhere!important}.tools,.menu{opacity:var(--phone-controls-alpha,1)!important}</style>";
                String html = rawHtml.contains("</head>") ? rawHtml.replace("</head>", guardHead + "</head>") : (guardHead + rawHtml);
                bytes = html.getBytes(StandardCharsets.UTF_8);
                extra += "Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://" + local + "; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; worker-src 'self' blob:\r\n";
            }
            if (path.equals("/figure-frame")) {
                String rawFrame = new String(bytes, StandardCharsets.UTF_8);
                String guardTag = "<script src=\"http://" + local + "/web/phone-audio-guard.js\"></script>";
                String frameHtml = rawFrame.contains("<head>") ? rawFrame.replace("<head>", "<head>" + guardTag)
                        : rawFrame.contains("</head>") ? rawFrame.replace("</head>", guardTag + "</head>")
                        : (guardTag + rawFrame);
                bytes = frameHtml.getBytes(StandardCharsets.UTF_8);
            }
            if (path.equals("/web/pet-app.js")) {
                // The page runs Coo's existing body and reports only its actual layout.
                // Its sandboxed figure does not receive a privileged Android bridge.
                String js = new String(bytes, StandardCharsets.UTF_8).replace("\r\n", "\n");
                js = replaceAnchor(js, "/socket?${params}`", "/socket?${params}${location.search.includes('&icon=1')?'&phoneIcon=1':''}`");
                // The two buttons remain available for an extra 0.75 seconds on touch devices.
                js = replaceAnchor(js, "const TOOLS_LINGER = .8;", "const TOOLS_LINGER = 1.55;");
                // A tap explicitly asks for the controls even while a phone-local keyboard animation settles.
                js = replaceAnchor(js, "&& !l.busy && menu.hidden && toolIds !== ''",
                        "&& (!l.busy || T < phoneToolsUntil) && menu.hidden && toolIds !== ''");
                // Replace desktop-only controls with actions that actually exist on the phone.
                js = replaceAnchor(js, "run: () => openInput(),", "run: () => send({t:'phone-action',action:'chat'}),");
                js = replaceAnchor(js, "run: () => toggleVoice(),", "run: () => send({t:'phone-action',action:'voice'}),");
                // The desktop hover microphone bypasses ACTIONS.voice through its own pointer handlers.
                js = replaceAnchor(js, "if (id === 'voice') wireVoiceTool(b);", "if (id === 'voice') b.addEventListener('click', () => { sfx.tick(); ACTIONS.voice.run(); });");
                js = replaceAnchor(js, "state: () => (!prefs.voice.enabled ? t('action.voiceOff')", "state: () => (!prefs.voice.enabled ? '按住录发语音' ");
                js = replaceAnchor(js, "const ACTIONS = {", "const ACTIONS = {\n" +
                        "  phonePeek:{icon:()=>'<svg viewBox=\"0 0 24 24\"><path fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" d=\"M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z\"/><circle cx=\"12\" cy=\"12\" r=\"3\" fill=\"currentColor\"/></svg>',state:()=> '看一眼手机屏幕',run:()=>send({t:'phone-action',action:'peek'})},\n" +
                        "  phoneScreen:{icon:()=>'<svg viewBox=\"0 0 24 24\"><rect x=\"5\" y=\"2\" width=\"14\" height=\"20\" rx=\"2\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"/><path d=\"M9 19h6\" stroke=\"currentColor\" stroke-width=\"2\"/></svg>',state:()=> '看屏幕设置',run:()=>send({t:'phone-action',action:'screen'})},");
                js = replaceAnchor(js, "send({ t: 'control', action: 'dress' })", "send({ t: 'phone-action', action: 'dress' })");
                js = replaceAnchor(js, "send({ t: 'control', action: 'settings' })", "send({ t: 'phone-action', action: 'settings' })");
                js = replaceAnchor(js, "send({ t: 'control', action: 'quit' })", "send({ t: 'phone-action', action: 'close' })");
                // The keyboard is an additional phone-local floor, never a desktop position change.
                js = replaceAnchor(js, "const floorGap = () => (host ? 2 + below : 48);",
                        "const phoneFloor=createPhoneFloor({height:()=>innerHeight,baseGap:()=>host ? 2+below : 48,layout:()=>at()," +
                        "move:(oldFloor,newFloor)=>{const p=at(); body?.set({bounds:bounds()}); " +
                        "if(p && typeof p.y==='number' && Math.abs(p.y-oldFloor)<12 && newFloor>oldFloor && !p.pressing && p.mode!=='air') " +
                        "body?.place(p.x,p.facing,newFloor);}," +
                        "jump:()=>{if(words.has('hop')) acts.unshift('hop'); else body?.cue('bounce');}," +
                        "land:()=>body?.cue('bounce'),now:()=>performance.now(),schedule:f=>requestAnimationFrame(f)});\n" +
                        "const floorGap = () => phoneFloor.gap();");
                js = replaceAnchor(js, "    case 'act': acts.push(...m.actions); holdRoam(20); break;\n",
                        "    case 'act': {\n" +
                        "      if (m.interrupt) { acts.length=0; actUntil=T; actWord=null; try { body?.do('interrupt-animation'); } catch (_) {} }\n" +
                        "      const __list = Array.isArray(m.actions) ? m.actions.filter(x => typeof x === 'string' && x) : [];\n" +
                        "      const __hold = typeof m.hold_ms === 'number' && Number.isFinite(m.hold_ms) && m.hold_ms > 0 ? Math.min(30, m.hold_ms / 1000) : 0;\n" +
                        "      if (__list.length) {\n" +
                        "        for (let __i = 0; __i < __list.length; __i++) {\n" +
                        "          acts.push(__i === __list.length - 1 && __hold > 0 ? { word: __list[__i], holdSec: __hold } : __list[__i]);\n" +
                        "        }\n" +
                        "        holdRoam(Math.max(20, __hold + 5));\n" +
                        "      }\n" +
                        "      break;\n" +
                        "    }\n");
                js = replaceAnchor(js, "function stepActs() {\n  if (T < actUntil || !acts.length) return;\n  const l = at();\n  if (!l || l.busy) return;\n  const a = acts.shift();\n  body.do(a);\n  actWord = a;\n  actUntil = T + (words.get(a)?.seconds ?? 1);\n  holdRoam(15);\n}",
                        "function __cooCanExecuteAction(w) {\n" +
                        "  if (typeof w !== 'string' || !w) return false;\n" +
                        "  if (w === 'interrupt-animation') return true;\n" +
                        "  if (words.has(w)) return true;\n" +
                        "  if (Array.isArray(body?.words)) return body.words.includes(w);\n" +
                        "  return words.size === 0;\n" +
                        "}\n" +
                        "function stepActs() {\n" +
                        "  if (T < actUntil || !acts.length) return;\n" +
                        "  const l = at();\n" +
                        "  if (!l || l.busy) return;\n" +
                        "  while (acts.length) {\n" +
                        "    const raw = acts.shift();\n" +
                        "    const a = typeof raw === 'string' ? raw : raw?.word;\n" +
                        "    const holdSec = typeof raw === 'object' && raw && typeof raw.holdSec === 'number' ? raw.holdSec : 0;\n" +
                        "    if (!__cooCanExecuteAction(a)) continue;\n" +
                        "    try { body?.do(a); } catch (_) {}\n" +
                        "    actWord = a;\n" +
                        "    actUntil = T + Math.max(words.get(a)?.seconds ?? 1, holdSec);\n" +
                        "    holdRoam(Math.max(15, holdSec + 5));\n" +
                        "    break;\n" +
                        "  }\n" +
                        "}");
                js = replaceAnchor(js, "switch (m.t) {\n    case 'init':",
                        "if ((m.t === 'init' || m.t === 'prefs') && typeof m.sound === 'boolean') window.__cooSetSoundEnabled?.(m.sound);\n" +
                        "switch (m.t) {\n" +
                        "    case 'interrupt':\n" +
                        "    case 'phone-interrupt': acts.length=0; actUntil=T; actWord=null; try { body?.do('interrupt-animation'); } catch (_) {} break;\n" +
                        "    case 'phone-keyboard': if (typeof phoneFloor !== 'undefined') phoneFloor.receive(m.visible,m.gap); break;\n    case 'init':");
                js = bindAnimationSuspension(js);
                js += "\n" + keyboardScript + "\nwindow.__cooMobileKeyboard = (visible,gap) => onOrder({t:'phone-keyboard',visible,gap});\n" +
                        "let phoneToolsUntil=0;window.__cooPhoneShowTools=()=>{phoneToolsUntil=T+4;toolsUntil=Math.max(toolsUntil,phoneToolsUntil);window.__cooWakeLayout?.(false);};\n" +
                        "let __cooSuspended=false,__cooLayoutTimer=0,__cooLastLayoutKey='',__cooLastChangeAt=performance.now();\n" +
                        "function __cooScheduleTick(delay){if(__cooSuspended)return;clearTimeout(__cooLayoutTimer);__cooLayoutTimer=setTimeout(__cooLayoutTick,delay);}\n" +
                        "function __cooReportLayout(force){if(__cooSuspended)return null;const l=at(),b=l?.box;if(b){const ui=[...document.querySelectorAll('.bubble:not(.status):not(.fading):not([hidden]), .menu:not([hidden]), .tools:not([hidden])')].filter(e=>getComputedStyle(e).visibility!=='hidden').map(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,kind:e.id==='tools'?'tools':''}}).filter(r=>r.w>0&&r.h>0);const key=Math.round(b.x)+','+Math.round(b.y)+','+Math.round(b.w)+','+Math.round(b.h)+'|'+innerWidth+'x'+innerHeight+'|'+ui.map(r=>Math.round(r.x)+','+Math.round(r.y)+','+Math.round(r.w)+','+Math.round(r.h)+':'+r.kind).join(';');if(force||key!==__cooLastLayoutKey){__cooLastLayoutKey=key;__cooLastChangeAt=performance.now();send({t:location.search.includes('&icon=1')?'phone-icon-layout':'phone-layout',x:b.x,y:b.y,w:b.w,h:b.h,ui,viewportW:innerWidth,viewportH:innerHeight});}}return l;}\n" +
                        "function __cooLayoutTick(){if(__cooSuspended)return;const l=__cooReportLayout(false);const active=!tools.hidden||!menu.hidden||l?.moving||(performance.now()-__cooLastChangeAt<1500);__cooScheduleTick(!tools.hidden?45:active?120:800);}\n" +
                        "window.__cooWakeLayout=(force)=>{if(__cooSuspended)return;__cooLastChangeAt=performance.now();requestAnimationFrame(()=>{__cooReportLayout(!!force);__cooScheduleTick(80);});};\n" +
                        "window.__cooSetSuspended=(flag)=>{const next=!!flag;if(__cooSuspended===next)return;__cooSuspended=next;if(typeof __cooSetAnimationSuspended==='function')__cooSetAnimationSuspended(next);window.__cooSetAudioSuspended?.(next);window.__cooSetBubbleSuspended?.(next);if(next){clearTimeout(__cooLayoutTimer);__cooLayoutTimer=0;}else{__cooLastLayoutKey='';window.__cooWakeLayout(true);}};\n" +
                        "let __cooToolsHidden=tools.hidden;new MutationObserver(()=>{if(tools.hidden!==__cooToolsHidden){__cooToolsHidden=tools.hidden;window.__cooWakeLayout(true);}else{window.__cooWakeLayout(false);}}).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','class']});\n" +
                        "for(const ev of ['pointerdown','pointerup','touchstart','touchend','resize'])window.addEventListener(ev,()=>window.__cooWakeLayout(false),{passive:true});\n" +
                        "__cooScheduleTick(0);\n";
                // Coo itself has no image thumbnail: reuse its own static SVG renderer, including its skin.
                js += "\nwindow.__cooPhoneIcon=(expected)=>{try{const s=normalizeSkin(expected);" +
                        "if(s.figure!=='coo'||JSON.stringify(s)!==JSON.stringify(normalizeSkin(skin)))return false;" +
                        "const svg='<svg xmlns=\"http://www.w3.org/2000/svg\" data-theme=\"light\" viewBox=\"-24 -40 304 320\">'+" +
                        "'<style>'+COO_CSS+skinCss(s,':root')+'</style>'+mini('neutral',s)+'</svg>';" +
                        "const im=new Image();im.onload=()=>{try{const c=document.createElement('canvas');c.width=192;c.height=192;" +
                        "c.getContext('2d').drawImage(im,0,0,192,192);send({t:'phone-icon-image',look:JSON.stringify(expected),data:c.toDataURL('image/png').split(',')[1]});}catch(e){}};" +
                        "im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);return true;}catch(e){return false;}};\n";
                js += "\n" + bubbleControlsScript + "\n";
                bytes = js.getBytes(StandardCharsets.UTF_8);
            }
            if (path.equals("/figure-frame")) extra += "Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src http://" + local + " 'wasm-unsafe-eval'; img-src http://" + local + " data: blob:; media-src http://" + local + " blob:; worker-src blob:; style-src 'unsafe-inline'; connect-src http://" + local + "; frame-ancestors http://" + local + "\r\n";
            if (path.startsWith("/packs/")) extra += "Content-Security-Policy: sandbox allow-scripts; default-src 'none'\r\n";
            if (publicAsset) {
                String etag = cacheableAsset ? ("\"" + hash(bytes).substring(0, 16) + "\"") : "";
                extra += publicAssetHeaders(path, origin, etag);
                if (cacheableAsset && etagMatches(ifNoneMatch, etag)) { notModifiedResponse(out, extra); return; }
            }
            response(out, 200, resource.mime, bytes, extra);
        } catch (Exception error) {
            recordFailure(error);
            if (!upgraded) try { response(socket.getOutputStream(), 503, "text/plain; charset=utf-8", "无法取得 Coo 角色资源，请检查连接。".getBytes(StandardCharsets.UTF_8), ""); } catch (Exception ignoredAgain) {}
        }
        finally { viewers.removeIf(viewer -> viewer.socket == socket); sockets.remove(socket); try { socket.close(); } catch (Exception ignored) {} }
    }

    private void websocket(Socket socket, InputStream in, OutputStream out, String key, boolean icon,
            StateSnapshot initSnapshot, PetPrefsBroadcastCoordinator.InitToken initToken) throws Exception {
        String accept = Base64.encodeToString(MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)), Base64.NO_WRAP);
        out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII)); out.flush();
        Viewer viewer = new Viewer(socket, out, icon);
        String initPayload = initSnapshot.json.toString();
        // Write init before registering viewer so a concurrent sender or broadcast snapshot
        // cannot overtake init, and attach inside coordinator lock during onViewerJoined so
        // no in-flight poll can snapshot this viewer before join discrepancy is evaluated.
        synchronized (out) { sendFrame(out, initPayload, 1); }
        prefsCoordinator.onViewerJoined(initToken, initSnapshot.signature, () -> viewers.add(viewer));
        // Only actual gated touches are queued for Coo. Other page messages do
        // not pretend that a desktop tool action has run on the phone.
        while (!closed && !socket.isClosed()) {
            int a = in.read(), b = in.read(); if (a < 0 || b < 0) break;
            long length = b & 127; if (length == 126) length = ((long)read(in) << 8) | read(in); else if (length == 127) { length = 0; for (int i = 0; i < 8; i++) length = (length << 8) | read(in); }
            if (length < 0 || length > 1024 * 1024) break;
            byte[] mask = (b & 128) != 0 ? readBytes(in, 4) : null;
            byte[] payload = readBytes(in, (int) length);
            if (mask != null) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            int opcode = a & 15; if (opcode == 8) break;
            if (opcode == 9) sendFrame(out, payload, 10);
            if (opcode == 1) try {
                JSONObject event = new JSONObject(new String(payload, StandardCharsets.UTF_8));
                if (icon) {
                    if ("phone-icon-layout".equals(event.optString("t"))) onIconLayout.accept(event);
                    continue;
                }
                if ("touch".equals(event.optString("t")) && java.util.Arrays.asList("poke", "pet", "grab", "drop", "throw", "crash").contains(event.optString("kind"))) onTouch.accept(event.getString("kind"));
                if ("phone-layout".equals(event.optString("t"))) onLayout.accept(event);
                if (!icon && "figure".equals(event.optString("t")) && event.opt("ok") instanceof Boolean) {
                    String id = event.optString("id");
                    if (!id.isEmpty() && id.length() <= 128) {
                        boolean ok = event.getBoolean("ok");
                        if (ok) prefsCoordinator.setFigureReady(true);
                        // Keep only fixed classifications and identity comparisons. The
                        // upstream reason can contain local URLs, paths or pack text.
                        DiagnosticLog.FigureFailure reason = ok ? DiagnosticLog.FigureFailure.UNKNOWN
                                : DiagnosticLog.classifyFigureFailure(event.optString("reason", ""));
                        figureListener.accept(new JSONObject().put("ok", ok)
                                .put("target_match", !expectedFigure.isEmpty() && expectedFigure.equals(id))
                                .put("default_figure", "coo".equals(id)).put("reason_kind", reason.code));
                    }
                }
                if ("phone-icon-image".equals(event.optString("t"))) onIconLayout.accept(event);
                if ("phone-action".equals(event.optString("t"))) onAction.accept(event.optString("action"));
                if ("prefs".equals(event.optString("t"))) updatePrefs(event);
            } catch (Exception ignored) { }
        }
    }
    private static String bindAnimationSuspension(String js) {
        // Keep the upstream clock and frame pacing. Own the pending callbacks only
        // so screen-off can cancel them and screen-on can resume on the next refresh.
        String clockAnchor = "let last = performance.now(), dueAt = 0, gap = 0;";
        String restingFrameAnchor = "setTimeout(() => requestAnimationFrame(frame), ";
        if (!js.contains(clockAnchor) || !js.contains(restingFrameAnchor)) return js;
        String animationBridge = """
                let __cooAnimationSuspended = false;
                let __cooAnimationRaf = 0, __cooRestingDelay = 0;
                function __cooRequestAnimationFrame() {
                  if (__cooAnimationSuspended || __cooAnimationRaf) return;
                  __cooAnimationRaf = requestAnimationFrame(now => {
                    __cooAnimationRaf = 0;
                    frame(now);
                  });
                }
                function __cooWaitForAnimationFrame(delay) {
                  __cooRestingDelay = setTimeout(() => {
                    __cooRestingDelay = 0;
                    __cooRequestAnimationFrame();
                  }, delay);
                }
                function __cooSetAnimationSuspended(paused) {
                  __cooAnimationSuspended = paused;
                  if (paused) {
                    clearTimeout(__cooRestingDelay);
                    __cooRestingDelay = 0;
                    if (__cooAnimationRaf) cancelAnimationFrame(__cooAnimationRaf);
                    __cooAnimationRaf = 0;
                  } else {
                    last = performance.now();
                    dueAt = 0;
                    gap = 0;
                    __cooRequestAnimationFrame();
                  }
                }
                """;
        return js.replace(restingFrameAnchor, "__cooWaitForAnimationFrame(")
                .replace("requestAnimationFrame(frame)", "__cooRequestAnimationFrame()")
                .replace(clockAnchor, clockAnchor + "\n" + animationBridge);
    }
    private static String replaceAnchor(String source, String target, String replacement) {
        return source.contains(target) ? source.replace(target, replacement) : source;
    }
    private static String publicAssetHeaders(String path, String origin, String etag) {
        String cacheControl = path.startsWith("/packs/") ? "private, no-cache, must-revalidate" : "private, max-age=300";
        return PetAssetHttpHeaders.corsAndCacheHeaders(path, origin, cacheControl, etag);
    }
    private void serveStaticJs(OutputStream out, String path, String origin, String ifNoneMatch, String script) throws Exception {
        byte[] scriptBytes = script.getBytes(StandardCharsets.UTF_8);
        String etag = "\"" + hash(scriptBytes).substring(0, 16) + "\"";
        String extra = publicAssetHeaders(path, origin, etag);
        if (etagMatches(ifNoneMatch, etag)) { notModifiedResponse(out, extra); return; }
        response(out, 200, "application/javascript; charset=utf-8", scriptBytes, extra);
    }
    private static final class StateSnapshot {
        final JSONObject json;
        final String signature;
        StateSnapshot(JSONObject json, String signature) {
            this.json = json;
            this.signature = signature;
        }
    }
    private StateSnapshot fetchStateSnapshot() throws Exception {
        byte[] rawBytes = resource("/api/state").bytes;
        return new StateSnapshot(buildPrefsSnapshot(rawBytes), hash(rawBytes));
    }
    private JSONObject buildPrefsSnapshot(byte[] rawBytes) throws Exception {
        lastSnapshotAt = android.os.SystemClock.elapsedRealtime();
        JSONObject init = new JSONObject(new String(rawBytes, StandardCharsets.UTF_8));
        JSONObject skin = init.optJSONObject("skin");
        expectedFigure = skin == null ? "" : skin.optString("figure", "coo");
        refreshShenshenRevision(skin);
        refreshTrackedFigureRevision(skin);
        if (skin != null) onLook.accept(skin);
        init.put("mic", false); init.put("startX", 0.5); init.put("startY", JSONObject.NULL);
        // Phone taps always expose these two phone-local actions, independently of desktop hover preferences.
        init.put("doubleClickChat", false);
        init.put("hoverButtons", new JSONArray().put("chat").put("voice"));
        JSONObject bot = init.optJSONObject("bot");
        if (bot == null) { bot = new JSONObject(); init.put("bot", bot); }
        bot.put("controls", true); bot.put("quitPrompt", "关闭手机上的小人？"); bot.put("quitLabel", "关闭小人");
        bot.put("buttons", new JSONObject().put("pause", false).put("settings", true).put("quit", true).put("dress", true));
        JSONObject voice = init.optJSONObject("voice"); if (voice != null) voice.put("enabled", false);
        JSONObject speech = init.optJSONObject("speech"); if (speech != null) speech.put("enabled", false);
        return init;
    }
    private void updatePrefs(JSONObject event) {
        try {
            JSONObject value = new JSONObject();
            String theme = event.optString("theme");
            if ("dark".equals(theme) || "light".equals(theme)) value.put("theme", theme);
            if (event.opt("sound") instanceof Boolean) value.put("sound", event.getBoolean("sound"));
            if (value.length() == 0) return;
            final PetPrefsBroadcastCoordinator.MutationToken mutationToken = prefsCoordinator.beginMutation();
            workers.execute(() -> {
                try {
                    if (connection.cloudDock) {
                        CooDockCloudClient.requestJson(settings.context(), connection, "POST", "/v1/pet/prefs", value);
                    } else {
                        HttpURLConnection request = CooHttp.open(connection, "/v1/pet/prefs");
                        try {
                            request.setRequestMethod("POST"); request.setConnectTimeout(5000); request.setReadTimeout(5000); request.setDoOutput(true);
                            request.setRequestProperty("Authorization", "Bearer " + connection.token()); request.setRequestProperty("Content-Type", "application/json");
                            try (OutputStream out = request.getOutputStream()) { out.write(value.toString().getBytes(StandardCharsets.UTF_8)); }
                            if (request.getResponseCode() / 100 != 2) throw new IllegalStateException("PET_PREFS_UNAVAILABLE");
                        } finally { request.disconnect(); }
                    }
                    StateSnapshot updated = fetchStateSnapshot();
                    updated.json.put("t", "prefs");
                    prefsCoordinator.publishMutation(mutationToken, updated.signature, updated.json.toString(), true);
                } catch (Exception error) {
                    onAction.accept("prefs-error");
                    try {
                        StateSnapshot actual = fetchStateSnapshot();
                        actual.json.put("t", "prefs");
                        prefsCoordinator.publishMutation(mutationToken, actual.signature, actual.json.toString(), false);
                    } catch (Exception ignored) {
                        prefsCoordinator.abortMutation(mutationToken);
                    }
                }
            });
        } catch (Exception ignored) { onAction.accept("prefs-error"); }
    }
    private void broadcastPrefsFrame(Viewer[] snapshot, String data) {
        if (closed) return;
        for (Viewer viewer : snapshot) {
            if (viewer != null && !viewer.socket.isClosed()) writeViewerFrame(viewer, data);
        }
    }
    private void writeViewerFrame(Viewer viewer, String data) {
        try {
            sendFrame(viewer.output, data, 1);
        } catch (Exception error) {
            viewers.remove(viewer);
            // A failed output must also end the socket so the renderer reconnects.
            try { viewer.socket.close(); } catch (Exception ignored) { }
        }
    }
    void send(JSONObject value) {
        if (closed) return;
        final String data = value.toString();
        try {
            outbound.execute(() -> {
                for (Viewer viewer : viewers) {
                    if (viewer.icon && !"prefs".equals(value.optString("t"))) continue;
                    writeViewerFrame(viewer, data);
                }
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) { /* Shutting down. */ }
    }
    private void sendFrame(OutputStream out, String text, int opcode) throws Exception { sendFrame(out, text.getBytes(StandardCharsets.UTF_8), opcode); }
    private void sendFrame(OutputStream out, byte[] data, int opcode) throws Exception {
        synchronized (out) {
            out.write(0x80 | opcode);
            if (data.length < 126) out.write(data.length);
            else if (data.length <= 65535) { out.write(126); out.write(data.length >>> 8); out.write(data.length); }
            else { out.write(127); for (int i = 7; i >= 0; i--) out.write((int)(((long)data.length >>> (8 * i)) & 255)); }
            out.write(data); out.flush();
        }
    }

    private synchronized void refreshShenshenRevision(JSONObject skin) {
        String figure = skin == null ? "" : skin.optString("figure");
        if (!"shenshen-maid-mobile".equals(figure) && !"shenshen-maid-hq".equals(figure)
                && !"shenshen-dual-quality".equals(figure) && !"shenshen-gait-dual1".equals(figure)
                && !"shenshen-gait-dual2".equals(figure) && !"shenshen-gait-p2".equals(figure)
                && !"shenshen-gait-hq2".equals(figure) && !"shenshen-gait-dual3".equals(figure)
                && !"shenshen-gait-p3".equals(figure) && !"shenshen-gait-hq3".equals(figure)) {
            shenshenRevision = null; shenshenFigure = null; shenshenCheckedAt = -1; return;
        }
        if (!figure.equals(shenshenFigure)) {
            shenshenRevision = null; shenshenFigure = figure; shenshenCheckedAt = -1;
        }
        long now = android.os.SystemClock.elapsedRealtime();
        if (shenshenRevision != null && shenshenCheckedAt >= 0 && now - shenshenCheckedAt < 300_000L) return;
        shenshenCheckedAt = now;
        try {
            String manifestPath = "/packs/" + figure + "/figure.json";
            diskTransfer.invalidatePath(manifestPath);
            fallbackCheckedAt.remove(manifestPath);
            byte[] bytes = resource(manifestPath).smallBytes();
            JSONObject manifest = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            if (figure.equals(manifest.optString("id"))) {
                String revision = hash(bytes);
                if ("shenshen-dual-quality".equals(figure) || "shenshen-gait-dual1".equals(figure)
                        || "shenshen-gait-dual2".equals(figure) || "shenshen-gait-dual3".equals(figure)) {
                    String phoneId = "shenshen-gait-dual3".equals(figure) ? "shenshen-gait-p3" :
                            ("shenshen-gait-dual2".equals(figure) ? "shenshen-gait-p2" :
                            ("shenshen-gait-dual1".equals(figure) ? "shenshen-gait-p1" : "shenshen-phone-480"));
                    String phoneManifestPath = "/packs/" + phoneId + "/figure.json";
                    diskTransfer.invalidatePath(phoneManifestPath);
                    fallbackCheckedAt.remove(phoneManifestPath);
                    byte[] phoneBytes = resource(phoneManifestPath).smallBytes();
                    JSONObject phoneManifest = new JSONObject(new String(phoneBytes, StandardCharsets.UTF_8));
                    if (!phoneId.equals(phoneManifest.optString("id"))) return;
                    revision += "-" + hash(phoneBytes);
                }
                if (shenshenRevision != null && !revision.equals(shenshenRevision)) {
                    diskTransfer.clearChecked();
                    fallbackCheckedAt.clear();
                    fallbackInvalidatedAt = System.currentTimeMillis();
                }
                shenshenRevision = revision;
            }
        } catch (Exception unavailable) { /* Keep the last verified revision while offline. */ }
    }

    private synchronized void refreshTrackedFigureRevision(JSONObject skin) {
        String figure = skin == null ? "" : skin.optString("figure", "");
        if (figure.isEmpty() || "coo".equals(figure) || figure.contains("/") || figure.contains("\\") || figure.contains("..")) return;
        if (!figure.equals(trackedFigureId)) {
            trackedFigureId = figure;
            trackedFigureHash = "";
            trackedFigureCheckedAt = -1;
        }
        long now = android.os.SystemClock.elapsedRealtime();
        if (trackedFigureCheckedAt >= 0 && now - trackedFigureCheckedAt < 300_000L) return;
        trackedFigureCheckedAt = now;
        try {
            String manifestPath = "/packs/" + figure + "/figure.json";
            diskTransfer.invalidatePath(manifestPath);
            fallbackCheckedAt.remove(manifestPath);
            byte[] bytes = resource(manifestPath).smallBytes();
            String manifestHash = hash(bytes);
            if (!trackedFigureHash.isEmpty() && !manifestHash.equals(trackedFigureHash)) {
                diskTransfer.clearChecked();
                fallbackCheckedAt.clear();
                fallbackInvalidatedAt = System.currentTimeMillis();
            }
            trackedFigureHash = manifestHash;
        } catch (Exception unavailable) { /* Keep cached pack assets while offline. */ }
    }

    private static final class Resource {
        final byte[] bytes; final String mime; final File file; final String revision;
        Resource(byte[] b, String m) { bytes=b; mime=m; file=null; revision=""; }
        Resource(PetDiskTransfer.Entry e) { bytes=null; mime=e.mime; file=e.file; revision=e.revision; }
        byte[] smallBytes() throws Exception {
            if (bytes!=null) return bytes;
            if (file.length()>MAX) throw new IllegalStateException("PET_RESOURCE_TOO_LARGE");
            return Files.readAllBytes(file.toPath());
        }
    }
    private Resource resource(String path) throws Exception {
        if (path.startsWith("/packs/") || path.startsWith("/web/")) {
            downloads.acquire();
            try {
                if (closed) throw new InterruptedException();
                return new Resource(diskTransfer.get(path, (offset, revision) -> fetchChunk(path, offset, revision)));
            } catch (PetDiskTransfer.PermanentFailure unsupported) {
                if (!"PET_TRANSFER_UNSUPPORTED".equals(unsupported.getMessage())) throw unsupported;
                // Old paired Worlds remain usable within their former size limit; fall through to PetAssetCache/fetchResource.
            } finally { downloads.release(); }
        }
        String revision = shenshenRevision;
        String figure = shenshenFigure;
        boolean shenshenAsset = (figure != null && path.startsWith("/packs/" + figure + "/")) ||
                ("shenshen-dual-quality".equals(figure) && path.startsWith("/packs/shenshen-phone-480/")) ||
                ("shenshen-gait-dual1".equals(figure) && path.startsWith("/packs/shenshen-gait-p1/")) ||
                ("shenshen-gait-dual2".equals(figure) && path.startsWith("/packs/shenshen-gait-p2/")) ||
                ("shenshen-gait-dual3".equals(figure) && path.startsWith("/packs/shenshen-gait-p3/")) ||
                path.startsWith("/packs/shenshen-mobile-assets-");
        if (revision != null && shenshenAsset && path.endsWith("/anim.webp")) {
            PetAssetCache.Entry cached = assetCache.get(path, revision, System.currentTimeMillis(),
                    resourceBackoff.active(android.os.SystemClock.elapsedRealtime()), () -> {
                Resource fetched = fetchResource(path, false);
                return new PetAssetCache.Entry(fetched.bytes, fetched.mime);
            });
            return new Resource(cached.bytes, cached.mime);
        }
        return fetchResource(path, true);
    }

    private boolean isFallbackCacheFresh(String path, File payload) {
        long nowElapsed = android.os.SystemClock.elapsedRealtime();
        Long checkedAt = fallbackCheckedAt.get(path);
        if (path.startsWith("/packs/") && !path.endsWith("/figure.json")) {
            if (checkedAt != null && nowElapsed - checkedAt < PetAssetCache.FRESH_MS) return true;
            long lastModified = payload.lastModified();
            long wallNow = System.currentTimeMillis();
            return lastModified > fallbackInvalidatedAt && wallNow >= lastModified
                    && wallNow - lastModified < PetAssetCache.FRESH_MS;
        }
        if (path.endsWith("/figure.json") || path.startsWith("/web/")) {
            return checkedAt != null && nowElapsed - checkedAt < 300_000L;
        }
        if (path.equals("/pet") || path.equals("/figure-frame")) {
            return checkedAt != null && nowElapsed - checkedAt < 30_000L;
        }
        return false;
    }

    private void storeFallbackCache(String path, File payload, File mimeFile, byte[] data, String mime) throws Exception {
        File tmp = File.createTempFile("pet-", ".tmp", cache);
        Files.write(tmp.toPath(), data);
        Files.move(tmp.toPath(), payload.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        Files.write(mimeFile.toPath(), mime.getBytes(StandardCharsets.UTF_8));
        payload.setLastModified(System.currentTimeMillis());
        fallbackCheckedAt.put(path, android.os.SystemClock.elapsedRealtime());
    }

    private Resource fetchResource(String path, boolean generalCache) throws Exception {
        // Live configuration must never masquerade as a current successful
        // sync when authentication or the paired computer is unavailable.
        generalCache = generalCache && !path.startsWith("/api/");
        File payload = new File(cache, hash(path) + ".bin"), mimeFile = new File(cache, hash(path) + ".mime");
        if (!generalCache) return fetchResourceDirect(path, false, payload, mimeFile);
        synchronized (fallbackFetchLocks.computeIfAbsent(path, ignored -> new Object())) {
            return fetchResourceDirect(path, true, payload, mimeFile);
        }
    }

    private Resource fetchResourceDirect(String path, boolean generalCache, File payload, File mimeFile) throws Exception {
        boolean hasCached = payload.isFile() && mimeFile.isFile();
        if (generalCache && hasCached && (resourceBackoff.useCached(path, true, android.os.SystemClock.elapsedRealtime())
                || isFallbackCacheFresh(path, payload))) {
            return new Resource(Files.readAllBytes(payload.toPath()), new String(Files.readAllBytes(mimeFile.toPath()), StandardCharsets.UTF_8));
        }
        HttpURLConnection request = null;
        try {
            if (connection.cloudDock) {
                if (closed) throw new InterruptedException();
                JSONObject result = CooDockCloudClient.requestJson(settings.context(), connection, "GET",
                        "/v1/pet/resource?path=" + URLEncoder.encode(path, "UTF-8"), null);
                byte[] data = Base64.decode(result.getString("data"), Base64.DEFAULT);
                if (data.length > MAX) throw new IllegalStateException("PET_RESOURCE_TOO_LARGE");
                String mime = result.optString("mime", "application/octet-stream");
                if (mime.contains("\r") || mime.contains("\n")) throw new IllegalStateException("PET_MIME_INVALID");
                resourceBackoff.succeeded();
                if (generalCache) storeFallbackCache(path, payload, mimeFile, data, mime);
                return new Resource(data, mime);
            }
            if (relay != null) {
                relayResources.acquire();
                try {
                    if (closed) throw new InterruptedException();
                    discoverRelay();
                    JSONObject result = relay.request("GET", "/v1/pet/resource?path=" + URLEncoder.encode(path, "UTF-8"), null);
                    byte[] data = Base64.decode(result.getString("data"), Base64.DEFAULT);
                    if (data.length > MAX) throw new IllegalStateException("PET_RESOURCE_TOO_LARGE");
                    String mime = result.optString("mime", "application/octet-stream");
                    if (mime.contains("\r") || mime.contains("\n")) throw new IllegalStateException("PET_MIME_INVALID");
                    resourceBackoff.succeeded();
                    if (generalCache) storeFallbackCache(path, payload, mimeFile, data, mime);
                    return new Resource(data, mime);
                } finally { relayResources.release(); }
            }
            request = CooHttp.open(connection, "/v1/pet/resource?path=" + URLEncoder.encode(path, "UTF-8"));
            request.setInstanceFollowRedirects(false); request.setConnectTimeout(5000); request.setReadTimeout(12000);
            request.setRequestProperty("Authorization", "Bearer " + connection.token());
            if (request.getResponseCode() != 200) throw new IllegalStateException("PET_RESOURCE_UNAVAILABLE");
            String mime = request.getContentType(); if (mime == null || mime.contains("\r") || mime.contains("\n")) mime = "application/octet-stream";
            byte[] data;
            try (InputStream in = request.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192]; int n; while ((n = in.read(buf)) != -1) { if (out.size() + n > MAX) throw new IllegalStateException("PET_RESOURCE_TOO_LARGE"); out.write(buf, 0, n); } data = out.toByteArray();
            }
            resourceBackoff.succeeded();
            if (generalCache) {
                // Replace only a complete cached asset. An interrupted transfer keeps the previous one.
                storeFallbackCache(path, payload, mimeFile, data, mime);
            }
            return new Resource(data, mime);
        } catch (Exception unavailable) {
            resourceBackoff.failed(android.os.SystemClock.elapsedRealtime());
            if (!generalCache || !payload.isFile() || !mimeFile.isFile()) throw unavailable;
            return new Resource(Files.readAllBytes(payload.toPath()), new String(Files.readAllBytes(mimeFile.toPath()), StandardCharsets.UTF_8));
        } finally { if (request != null) request.disconnect(); }
    }
    private PetDiskTransfer.Chunk fetchChunk(String path, long offset, String revision) throws Exception {
        String query = "/v1/pet/resource?transfer=chunks&path=" + URLEncoder.encode(path,"UTF-8")
                + "&offset=" + offset + "&revision=" + revision;
        JSONObject value;
        if (connection.cloudDock) {
            try { value = CooDockCloudClient.requestJson(settings.context(), connection, "GET", query, null); }
            catch (SyncHttpFailure failure) {
                if (failure.status == 409) throw new PetDiskTransfer.ChangedFailure();
                if (failure.status == 400) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_UNSUPPORTED");
                if (failure.status == 401 || failure.status == 403 || failure.status == 404) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_DENIED");
                throw failure;
            }
        } else if (relay != null) {
            discoverRelay();
            try { value = relay.request("GET",query,null); }
            catch (PublicRelayClient.Failure failure) {
                if (failure.status==409) throw new PetDiskTransfer.ChangedFailure();
                if (failure.status==400) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_UNSUPPORTED");
                if (failure.status==401 || failure.status==403 || failure.status==404) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_DENIED");
                throw failure;
            }
        } else {
            HttpURLConnection request=CooHttp.open(connection,query);
            try {
                request.setInstanceFollowRedirects(false); request.setConnectTimeout(15000); request.setReadTimeout(60000);
                request.setRequestProperty("Authorization","Bearer "+connection.token());
                int status=request.getResponseCode();
                if(status!=200) {
                    settings.diagnostics().record(DiagnosticLog.Event.PET, DiagnosticLog.Action.PET,
                            DiagnosticLog.Result.FAIL, DiagnosticLog.Metric.HTTP_STATUS,status,true);
                    if(status==400) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_UNSUPPORTED");
                    if(status==409) throw new PetDiskTransfer.ChangedFailure();
                    if(status==401 || status==403 || status==404) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_DENIED");
                    throw new java.io.IOException("PET_TRANSFER_HTTP_"+status);
                }
                String type=request.getContentType();
                if(type==null || !type.contains("application/json")) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_UNSUPPORTED");
                try(InputStream in=request.getInputStream()) { value=new JSONObject(new String(readBounded(in,2*1024*1024),StandardCharsets.UTF_8)); }
            } finally { request.disconnect(); }
        }
        if(value.optInt("transfer")!=1) throw new PetDiskTransfer.PermanentFailure("PET_TRANSFER_UNSUPPORTED");
        PetDiskTransfer.Chunk chunk=new PetDiskTransfer.Chunk();
        chunk.pending="pending".equals(value.optString("state"));
        if(chunk.pending) { chunk.received=value.optLong("received"); return chunk; }
        chunk.offset=value.getLong("offset"); chunk.total=value.getLong("total"); chunk.revision=value.getString("revision");
        chunk.mime=value.getString("mime"); chunk.sha256=value.getString("sha256");
        chunk.data=Base64.decode(value.getString("data"),Base64.DEFAULT); return chunk;
    }
    private static byte[] readBounded(InputStream in,int limit) throws Exception {
        ByteArrayOutputStream bytes=new ByteArrayOutputStream(); byte[] block=new byte[8192]; int n;
        while((n=in.read(block))!=-1) { if(bytes.size()+n>limit)throw new java.io.IOException("PET_RESPONSE_TOO_LARGE"); bytes.write(block,0,n); }
        return bytes.toByteArray();
    }
    private static void fileResponse(OutputStream out,Resource resource,String extra,String range) throws Exception {
        long total=resource.file.length(),start=0,end=total-1;
        if(!range.isEmpty()) {
            try {
                if(!range.matches("bytes=[0-9]*-[0-9]*"))throw new IllegalArgumentException();
                String[] bounds=range.substring(6).split("-",-1);
                if(bounds[0].isEmpty()) {long suffix=Long.parseLong(bounds[1]);if(suffix<=0)throw new IllegalArgumentException();start=Math.max(0,total-suffix);}
                else {start=Long.parseLong(bounds[0]);if(!bounds[1].isEmpty())end=Math.min(end,Long.parseLong(bounds[1]));}
                if(start>end || start>=total)throw new IllegalArgumentException();
            }catch(IllegalArgumentException invalid) {response(out,416,"text/plain",new byte[0],"Content-Range: bytes */"+total+"\r\n");return;}
            extra+="Content-Range: bytes "+start+"-"+end+"/"+total+"\r\n";
        }
        long length=end-start+1;
        String cacheHeader = extra.contains("Cache-Control:") ? "" : "Cache-Control: no-store\r\n";
        out.write(((range.isEmpty()?"HTTP/1.1 200 OK":"HTTP/1.1 206 Partial Content")+"\r\nContent-Type: "+resource.mime+"\r\nContent-Length: "+length
                +"\r\nAccept-Ranges: bytes\r\n"+cacheHeader+"X-Content-Type-Options: nosniff\r\nConnection: close\r\n"+extra+"\r\n").getBytes(StandardCharsets.US_ASCII));
        try(java.io.RandomAccessFile in=new java.io.RandomAccessFile(resource.file,"r")) {
            in.seek(start);byte[] block=new byte[65536];long remaining=length;int n;
            while(remaining>0 && (n=in.read(block,0,(int)Math.min(block.length,remaining)))!=-1){out.write(block,0,n);remaining-=n;}
        }
        out.flush();
    }
    private static String hash(String text) throws Exception {
        return hash(text.getBytes(StandardCharsets.UTF_8));
    }
    private static String hash(byte[] bytes) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder b = new StringBuilder(); for (byte v : digest) b.append(String.format(java.util.Locale.ROOT, "%02x", v)); return b.toString();
    }
    private static String line(InputStream in, int max) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream(); int c;
        while ((c = in.read()) != -1 && c != '\n') { if (c != '\r') out.write(c); if (out.size() > max) throw new IllegalStateException("REQUEST_TOO_LARGE"); }
        return c == -1 && out.size() == 0 ? null : out.toString(StandardCharsets.US_ASCII.name());
    }
    private static int read(InputStream in) throws Exception { int c = in.read(); if (c < 0) throw new java.io.EOFException(); return c; }
    private static byte[] readBytes(InputStream in, int n) throws Exception { byte[] b = new byte[n]; int pos=0; while (pos<n) { int count=in.read(b,pos,n-pos); if (count<0) throw new java.io.EOFException(); pos+=count; } return b; }
    private static boolean etagMatches(String header, String etag) {
        if (header == null || header.isEmpty()) return false;
        String trimmed = header.trim();
        if ("*".equals(trimmed)) return true;
        for (String candidate : trimmed.split(",")) {
            String item = candidate.trim();
            if (item.startsWith("W/")) item = item.substring(2).trim();
            if (etag.equals(item)) return true;
        }
        return false;
    }
    private static void notModifiedResponse(OutputStream out, String extra) throws Exception {
        String head = "HTTP/1.1 304 Not Modified\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n" + extra + "\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII)); out.flush();
    }
    private static void response(OutputStream out, int status, String mime, byte[] body, String extra) throws Exception {
        String safeMime = mime.replace("\r", "").replace("\n", "");
        String cacheHeader = extra.contains("Cache-Control:") ? "" : "Cache-Control: no-store\r\n";
        String head = "HTTP/1.1 " + status + (status == 200 ? " OK" : " Error") + "\r\nContent-Type: " + safeMime + "\r\nContent-Length: " + body.length + "\r\n" + cacheHeader + "X-Content-Type-Options: nosniff\r\nConnection: close\r\n" + extra + "\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII)); out.write(body); out.flush();
    }
    @Override public void close() {
        diskTransfer.close();
        closed = true;
        prefsCoordinator.close();
        try { server.close(); } catch (Exception ignored) {}
        if (relay != null) relay.close();
        for (Socket socket : sockets) try { socket.close(); } catch (Exception ignored) {}
        viewers.clear(); preferences.shutdownNow(); outbound.shutdownNow(); workers.shutdownNow();
    }
}
