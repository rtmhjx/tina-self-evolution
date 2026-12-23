package net.tina.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

/** Android owns the final channel, permission, heads-up and lock-screen behavior. */
@SuppressLint("MissingPermission")
final class WorldNotifications {
    static final String NORMAL = "coo_world_hints_v1", BANNER = "coo_world_hints_banner_v1";
    private final Context context;
    private final NotificationManager manager;
    private final WorldAlertSettings rules;
    WorldNotifications(Context context) {
        this.context = context; manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        rules = new WorldAlertSettings(context);
        NotificationChannel normal = new NotificationChannel(NORMAL, "World 提示", NotificationManager.IMPORTANCE_DEFAULT);
        normal.setDescription("来自桌宠和各 World 的提示"); normal.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        NotificationChannel banner = new NotificationChannel(BANNER, "World 重要提示（横幅）", NotificationManager.IMPORTANCE_HIGH);
        banner.setDescription("允许横幅的重要提示"); banner.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(normal); manager.createNotificationChannel(banner);
    }
    boolean canNotify() { return manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED); }
    void show(WorldHint hint) {
        if (!rules.get(hint.source, WorldAlertSettings.ENABLED) || !rules.get(hint.source, WorldAlertSettings.SHADE) || !canNotify()) return;
        showText(hint.source, hint.text, rules.get(hint.source, WorldAlertSettings.BANNER), rules.get(hint.source, WorldAlertSettings.LOCK), ("world:" + hint.source + ":" + hint.cursor).hashCode(), false);
    }
    void demo() {
        if (canNotify()) showText("使用提示", "左上角菜单 → 通知与提示：可按 World 调整气泡、通知栏、横幅和锁屏。", true, true, 133, true);
    }
    private void showText(String source, String text, boolean banner, boolean lock, int id, boolean demo) {
        Intent target = new Intent(context, MainActivity.class).putExtra(demo ? "open_notifications" : "open_events", true)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent open = PendingIntent.getActivity(context, demo ? 31 : 32, target, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String title = source.equals("desktop-pet") ? "桌宠提示" : source + " · 提示";
        Notification notification = new Notification.Builder(context, banner ? BANNER : NORMAL)
                .setSmallIcon(R.drawable.ic_tina).setContentTitle(title).setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text)).setContentIntent(open).setAutoCancel(true)
                .setVisibility(lock ? Notification.VISIBILITY_PUBLIC : Notification.VISIBILITY_SECRET)
                .setCategory(Notification.CATEGORY_MESSAGE).build();
        manager.notify("world-hint", id, notification);
    }
}
