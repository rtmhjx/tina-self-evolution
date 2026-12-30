package net.tina.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArraySet;

/** Process-wide single owner: UI and foreground service observe one durable sync loop. */
public final class MobileRuntime {
    public interface Observer {
        default void onStatus(String text, boolean recordsChanged) {}
        default void onMessages(int replies, int facts) {}
        default void onVisibilityChanged(boolean visible) {}
        default void onWorldEvents(org.json.JSONArray events) {}
        default void onDemoHint() {}
        default void onVoiceMuteChanged() {}
    }
    public interface SourceListener { void result(String text); }
    interface MediaListener { void result(MediaStore.Item item, String error); }
    private static MobileRuntime instance;
    public static synchronized MobileRuntime get(Context context) {
        if (instance == null) {
            Context application = context.getApplicationContext();
            instance = new MobileRuntime(application == null ? context : application);
        }
        return instance;
    }
    private final Context context;
    private final Settings settings;
    private final LocalStore store;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Set<Observer> observers = new CopyOnWriteArraySet<>();
    private final Set<Observer> visible = Collections.newSetFromMap(new IdentityHashMap<>());
    private final ConnectivityManager connectivity;
    private SyncClient client;
    private long generation;
    private boolean serviceActive, petVisible, screenRegistered;
    private String status = "尚未连接";
    private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context receiverContext, Intent intent) {
            synchronized (MobileRuntime.this) {
                if (client != null) client.setScreenInteractive(queryScreenInteractive());
            }
        }
    };
    private volatile ConnectivityManager.NetworkCallback networkCallback;

    // One callback per configured client. Capabilities already describe the
    // default route, so don't probe again from onAvailable or signal changes.
    private final class RouteObserver extends ConnectivityManager.NetworkCallback {
        private Network current;
        private boolean wifi, validated;
        private long revision;

        @Override public void onLost(Network network) {
            if (networkCallback != this || !network.equals(current)) return;
            current = null;
            revision++;
            Settings.setLanReachable(false);
            CooDockLanDirect.clearAll();
            refresh();
        }

        @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
            if (networkCallback != this) return;
            boolean nextWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
            boolean nextValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            if (network.equals(current) && wifi == nextWifi && validated == nextValidated) return;
            boolean initial = revision == 0;
            boolean wasLan = Settings.isLanReachable();
            if (!network.equals(current) && !initial) Settings.setLanReachable(false);
            current = network;
            wifi = nextWifi;
            validated = nextValidated;
            long probe = ++revision;
            if (!wifi) {
                Settings.setLanReachable(false);
                CooDockLanDirect.clearAll();
                if (!initial || wasLan) refresh();
                return;
            }
            CooDockLanDirect.reprobeAll();
            if (settings.lanEndpoint().isEmpty()) {
                Settings.setLanReachable(false);
                if (!initial || wasLan) refresh();
                return;
            }
            new Thread(() -> {
                boolean reachable = CooHttp.probeLan(settings, store);
                main.post(() -> {
                    if (networkCallback != this || probe != revision) return;
                    Settings.setLanReachable(reachable);
                    if (!initial || wasLan != reachable) refresh();
                });
            }, "coodock-wifi-lan-probe").start();
        }
    }
    private MobileRuntime(Context context) {
        this.context = context;
        settings = new Settings(context);
        store = LocalStore.get(context);
        connectivity = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        registerScreenReceiver();
    }
    public synchronized void refreshVoiceAlertState() {
        if (client != null) {
            client.setVoiceAlertsEnabled(!settings.voiceAlertMuted());
            client.refresh();
        }
        // The service already observes this runtime. Updating its notification
        // must not start a second service command, including during shutdown.
        for (Observer observer : observers) observer.onVoiceMuteChanged();
    }
    public synchronized void syncNativeCapabilitiesNow() {
        if (client != null) {
            client.syncNativeCapabilitiesNow();
        }
    }
    private boolean queryScreenInteractive() {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        return pm == null || pm.isInteractive();
    }
    private void registerScreenReceiver() {
        if (screenRegistered) return;
        try {
            IntentFilter filter = new IntentFilter();
            filter.addAction(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            filter.addAction(Intent.ACTION_USER_PRESENT);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(screenReceiver, filter);
            }
            screenRegistered = true;
        } catch (RuntimeException ignored) { }
    }
    Settings settings() { return settings; }
    public boolean backgroundEnabled() { return settings.backgroundEnabled(); }
    public synchronized boolean isRunning() { return client != null; }
    public synchronized int activeSyncCount() { return client == null ? 0 : 1; }
    public synchronized boolean isServiceActive() { return serviceActive; }
    public synchronized boolean isUiVisible() { return !visible.isEmpty(); }
    public synchronized String status() { return status; }
    public synchronized long generation() { return generation; }
    public void addObserver(Observer observer) {
        observers.add(observer);
        postStatus(observer, status(), false, generation());
    }
    public void removeObserver(Observer observer) { observers.remove(observer); }
    public synchronized void attachUi(Observer observer) {
        observers.add(observer);
        boolean wasVisible = !visible.isEmpty();
        visible.add(observer);
        reconcile();
        if (!wasVisible) postVisibility(true);
        postStatus(observer, status, true, generation);
        if (settings.backgroundEnabled() && !visible.isEmpty()) ensureBackgroundService();
    }
    public synchronized void detachUi(Observer observer) {
        observers.remove(observer);
        visible.remove(observer);
        reconcile();
        if (visible.isEmpty()) postVisibility(false);
    }
    /** User choice persists even if Android currently refuses a background start. */
    public boolean setBackgroundEnabled(boolean enabled) {
        if (enabled && settings.endpoint().isEmpty()) throw new IllegalStateException("请先保存手机通道连接");
        settings.backgroundEnabled(enabled);
        if (enabled) return ensureBackgroundService();
        synchronized (this) { serviceActive = false; reconcile(); }
        context.stopService(new Intent(context, MobileService.class));
        return true;
    }
    public synchronized void configurationChanged() {
        HostConnectionProfiles.refreshProjection(context);
        stopClient();
        reconcile();
        if (settings.backgroundEnabled() && !visible.isEmpty()) ensureBackgroundService();
    }
    public synchronized void refresh() { if (client != null) client.refresh(); }
    void demoHint() { for (Observer observer : observers) observer.onDemoHint(); }
    synchronized void setPetVisible(boolean visible) {
        petVisible = visible;
        if (client != null) client.setPetVisible(visible);
    }
    public synchronized void readSource(String id, SourceListener listener) {
        if (client == null) { listener.result("同步尚未运行；手机已存原文仍可阅读。"); return; }
        long current = generation;
        client.readSource(id, result -> {
            synchronized (MobileRuntime.this) {
                if (current != generation || client == null) return;
            }
            listener.result(result);
        });
    }
    synchronized void readMedia(String id, MediaListener listener) {
        if (client == null) { listener.result(null,"同步尚未运行"); return; }
        long current = generation;
        client.readMedia(id, (item,error) -> {
            synchronized (MobileRuntime.this) { if (current != generation || client == null) return; }
            listener.result(item,error);
        });
    }
    synchronized void serviceStarted() { serviceActive = true; reconcile(); }
    synchronized void serviceStopped() {
        serviceActive = false;
        reconcile();
        if (visible.isEmpty()) publishStatus(settings.backgroundEnabled()
                ? "后台服务已停止 · 打开 App 可重试恢复" : "后台已关闭 · 手机记录保留", false);
    }
    synchronized void startFailed() {
        serviceActive = false;
        reconcile();
        publishStatus("系统暂未允许后台启动 · 请打开 App 检查后台设置", false);
    }
    private synchronized boolean ensureBackgroundService() {
        if (!settings.backgroundEnabled()) return false;
        if (serviceActive) return true;
        try {
            context.startForegroundService(new Intent(context, MobileService.class));
            return true;
        } catch (RuntimeException unavailable) { startFailed(); return false; }
    }
    private void reconcile() {
        boolean needed = !visible.isEmpty() || (serviceActive && settings.backgroundEnabled());
        if (!needed) { stopClient(); return; }
        if (client == null) {
            long current = ++generation;
            client = new SyncClient(store, settings, new SyncClient.Listener() {
                @Override public void update(String text, boolean changed) {
                    synchronized (MobileRuntime.this) {
                        if (current == generation && client != null) publishStatus(text, changed);
                    }
                }
                @Override public void received(int replies, int facts) {
                    main.post(() -> {
                        synchronized (MobileRuntime.this) {
                            if (current != generation || client == null || !visible.isEmpty() || !serviceActive) return;
                        }
                        for (Observer observer : observers) observer.onMessages(replies, facts);
                    });
                }
                @Override public void worldEvents(org.json.JSONArray events) {
                    main.post(() -> {
                        synchronized (MobileRuntime.this) { if (current != generation || client == null) return; }
                        WorldNotifications notifications = new WorldNotifications(context);
                        WorldAlertSettings rules = new WorldAlertSettings(context);
                        for (int i = 0; i < events.length(); i++) {
                            org.json.JSONObject event = events.optJSONObject(i);
                            WorldHint hint = event == null ? null : WorldHint.from(event, rules.get(event.optString("source", ""), WorldAlertSettings.ALL_EVENTS));
                            if (hint != null) notifications.show(hint);
                        }
                        for (Observer observer : observers) observer.onWorldEvents(events);
                    });
                }
            });
            client.setForeground(!visible.isEmpty());
            client.setPetVisible(petVisible);
            client.setScreenInteractive(queryScreenInteractive());
            client.setVoiceAlertsEnabled(!settings.voiceAlertMuted());
            registerNetwork();
            client.start();
        } else client.setForeground(!visible.isEmpty());
    }
    private void stopClient() {
        generation++;
        if (client != null) { client.stop(); client = null; }
        if (networkCallback != null) {
            try { connectivity.unregisterNetworkCallback(networkCallback); } catch (RuntimeException ignored) {}
            networkCallback = null;
        }
    }
    private void registerNetwork() {
        if (connectivity == null || networkCallback != null) return;
        networkCallback = new RouteObserver();
        try { connectivity.registerDefaultNetworkCallback(networkCallback, main); }
        catch (RuntimeException ignored) { networkCallback = null; /* Periodic IO still retries. */ }
    }
    private void publishStatus(String text, boolean changed) {
        status = text;
        for (Observer observer : observers) postStatus(observer, text, changed, generation);
    }
    private void postStatus(Observer observer, String text, boolean changed, long current) {
        main.post(() -> {
            synchronized (MobileRuntime.this) { if (current != generation || !observers.contains(observer)) return; }
            observer.onStatus(text, changed);
        });
    }
    private void postVisibility(boolean value) {
        main.post(() -> {
            if (isUiVisible() != value) return;
            for (Observer observer : observers) observer.onVisibilityChanged(value);
        });
    }
}
