package net.tina.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/** Opt-in remote messaging FGS; the service never owns a second SyncClient. */
// Alert permission is checked below. An FGS must still supply its status notification when denied.
@android.annotation.SuppressLint("MissingPermission")
public final class MobileService extends Service {
    private static final String STATUS_CHANNEL = "tina_connection_v1";
    static final String MESSAGE_CHANNEL = MicAndNotifyPolicy.MESSAGE_CHANNEL_V2;
    private static final int STATUS_ID = 101, MESSAGE_ID = 102;
    private static final String STOP = "net.tina.mobile.STOP_BACKGROUND";
    static final String ACTION_TOGGLE_VOICE_MUTE = "net.tina.mobile.TOGGLE_VOICE_MUTE";
    static final String ACTION_REFRESH_VOICE_MUTE_UI = "net.tina.mobile.REFRESH_VOICE_MUTE_UI";
    static void refreshVoiceMuteUiIfRunning(android.content.Context context) {
        if (context == null) return;
        if (!MobileRuntime.get(context).isServiceActive()) return;
        try {
            context.startService(new Intent(context, MobileService.class).setAction(ACTION_REFRESH_VOICE_MUTE_UI));
        } catch (RuntimeException ignored) {}
    }
    private MobileRuntime runtime;
    private NotificationManager notifications;
    private int replies, facts;
    private long lastMessageAlertAtMs;
    private final MobileRuntime.Observer observer = new MobileRuntime.Observer() {
        @Override public void onStatus(String text, boolean changed) {
            if (runtime.isServiceActive()) notifications.notify(STATUS_ID, connectionNotification(text));
        }
        @Override public void onMessages(int newReplies, int newFacts) {
            if (runtime.isUiVisible() || !canNotify()) return;
            replies += newReplies; facts += newFacts;
            long now = android.os.SystemClock.elapsedRealtime();
            boolean shouldAlert = MicAndNotifyPolicy.shouldAlertMessage(lastMessageAlertAtMs, now);
            if (shouldAlert) lastMessageAlertAtMs = now;
            String text = replies > 0 && facts > 0 ? "有新的回复和跨端事项，点击查看"
                    : replies > 0 ? "有新的回复，点击查看" : "有新的跨端事项，点击查看";
            Notification notification = new Notification.Builder(MobileService.this, MESSAGE_CHANNEL)
                    .setSmallIcon(R.drawable.ic_tina).setContentTitle("Coo 有新消息").setContentText(text)
                    .setContentIntent(openApp()).setAutoCancel(true).setOnlyAlertOnce(!shouldAlert)
                    .setCategory(Notification.CATEGORY_MESSAGE)
                    .setVisibility(Notification.VISIBILITY_PRIVATE).setNumber(replies + facts).build();
            notifications.notify(MESSAGE_ID, notification);
        }
        @Override public void onVisibilityChanged(boolean visible) {
            if (visible) { notifications.cancel(MESSAGE_ID); replies = 0; facts = 0; lastMessageAlertAtMs = 0L; }
        }
    };
    @Override public void onCreate() {
        super.onCreate();
        runtime = MobileRuntime.get(this);
        notifications = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel status = new NotificationChannel(STATUS_CHANNEL, "后台连接状态", NotificationManager.IMPORTANCE_LOW);
        status.setDescription("低打扰显示连接及停止入口"); status.setShowBadge(false);
        NotificationChannel messages = new NotificationChannel(MESSAGE_CHANNEL, "新回复与跨端事项（高优先级）", NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription("只显示通用提示，不在锁屏暴露正文；开启横幅、震动与提示音");
        messages.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        messages.enableVibration(true);
        messages.setSound(android.provider.Settings.System.DEFAULT_NOTIFICATION_URI,
                new android.media.AudioAttributes.Builder()
                        .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
        notifications.createNotificationChannel(status); notifications.createNotificationChannel(messages);
        runtime.addObserver(observer);
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            runtime.setBackgroundEnabled(false);
            stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(); return START_NOT_STICKY;
        }
        if (intent != null && ACTION_TOGGLE_VOICE_MUTE.equals(intent.getAction())) {
            Settings settings = new Settings(this);
            boolean nextMuted = !settings.voiceAlertMuted();
            settings.setVoiceAlertMuted(nextMuted);
            if (nextMuted) NativeBridgeOwner.stopSpeakingIfRunning();
            runtime.refreshVoiceAlertState();
            if (runtime.isServiceActive()) notifications.notify(STATUS_ID, connectionNotification(runtime.status()));
            return START_STICKY;
        }
        if (intent != null && ACTION_REFRESH_VOICE_MUTE_UI.equals(intent.getAction())) {
            if (runtime.isServiceActive()) notifications.notify(STATUS_ID, connectionNotification(runtime.status()));
            return START_STICKY;
        }
        if (!runtime.backgroundEnabled()) { stopSelf(); return START_NOT_STICKY; }
        try {
            Notification notification = connectionNotification(runtime.status());
            if (Build.VERSION.SDK_INT >= 34) startForeground(STATUS_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
            else startForeground(STATUS_ID, notification);
        } catch (RuntimeException unavailable) {
            runtime.startFailed(); stopSelf(); return START_NOT_STICKY;
        }
        runtime.serviceStarted();
        WoePerceptionReporter.onServiceStarted(this);
        return START_STICKY;
    }
    @Override public void onDestroy() {
        WoePerceptionReporter.onServiceStopped(this);
        runtime.removeObserver(observer);
        runtime.serviceStopped();
        notifications.cancel(MESSAGE_ID);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    private boolean canNotify() {
        return notifications.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED);
    }
    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    private Notification connectionNotification(String text) {
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, MobileService.class).setAction(STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent toggleMute = PendingIntent.getService(this, 2, new Intent(this, MobileService.class).setAction(ACTION_TOGGLE_VOICE_MUTE),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        boolean muted = new Settings(this).voiceAlertMuted();
        String body = muted ? (text + "（语音提醒已静音）") : text;
        String muteLabel = muted ? "恢复语音" : "静音语音";
        return new Notification.Builder(this, STATUS_CHANNEL).setSmallIcon(R.drawable.ic_tina)
                .setContentTitle("奶coo · 后台连接").setContentText(body).setContentIntent(openApp())
                .setOngoing(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE)
                .setCategory(Notification.CATEGORY_SERVICE).setShowWhen(false)
                .addAction(new Notification.Action.Builder(null, "停止后台", stop).build())
                .addAction(new Notification.Action.Builder(null, muteLabel, toggleMute).build()).build();
    }
}
