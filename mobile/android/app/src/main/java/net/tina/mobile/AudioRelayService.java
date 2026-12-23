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

/** Foreground external-device transfer. No phone microphone capture or ASR lives here. */
public final class AudioRelayService extends Service {
    private static final String CHANNEL = "tina_audio_relay_v1", STOP = "net.tina.mobile.STOP_AUDIO_RELAY";
    private static final int ID = 110;
    private AudioRelayRuntime runtime;
    private NotificationManager manager;
    private final AudioRelayRuntime.Observer observer = () -> {
        if (manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)) manager.notify(ID, notification());
        if (runtime.startupFailed()) stopSelf();
    };
    @Override public void onCreate() {
        super.onCreate();
        runtime = AudioRelayRuntime.get(this);
        manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "多路麦克风中继", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("显示外设接收和上传状态，随时停止"); channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
        runtime.addObserver(observer);
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            runtime.enable(false); stopSelf(); return START_NOT_STICKY;
        }
        if (!runtime.settings().enabled()) { stopSelf(); return START_NOT_STICKY; }
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID, notification(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE | ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else startForeground(ID, notification());
            runtime.start();
            if (runtime.initializationComplete() && !runtime.running()) { stopSelf(); return START_NOT_STICKY; }
        } catch (RuntimeException denied) { runtime.stop(); stopSelf(); return START_NOT_STICKY; }
        return START_STICKY;
    }
    // This callback is introduced on API 35. Keeping the matching method is forward-safe while
    // the project still compiles against 34; the audio queue is durable when a service times out.
    public void onTimeout(int startId, int foregroundServiceType) { runtime.enable(false); stopSelf(); }
    @Override public void onDestroy() {
        runtime.removeObserver(observer); runtime.stop(); stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    private Notification notification() {
        PendingIntent open = PendingIntent.getActivity(this, 110, new Intent(this, MainActivity.class)
                .putExtra("open_audio_relay", true).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 111, new Intent(this, AudioRelayService.class).setAction(STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_tina)
                .setContentTitle("Tina · 多路麦克风中继").setContentText(runtime.status()).setContentIntent(open)
                .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false).setVisibility(Notification.VISIBILITY_PRIVATE)
                .addAction(new Notification.Action.Builder(null, "停止音频中继", stop).build()).build();
    }
}
