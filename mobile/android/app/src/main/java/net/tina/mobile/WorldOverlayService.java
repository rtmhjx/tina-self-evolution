// Generated from Tina by tools/sync-coo-workbench.mjs.
package net.tina.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** User-selected visual World panel. There is no default pet or automatic permission prompt. */
public final class WorldOverlayService extends Service {
    static final String CLOSE = "net.tina.mobile.world.CLOSE";
    private static final String CHANNEL = "tina_world_surface";
    private static final int NOTICE = 4205;
    private static volatile String surfaceState = "closed";
    private WindowManager windows;
    private LinearLayout panel;
    private WebView web;
    private WindowManager.LayoutParams layout;
    private boolean suspended;
    private boolean receiverRegistered;
    private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            String action = intent.getAction();
            if (Intent.ACTION_SCREEN_OFF.equals(action)) applySuspended(true);
            else if (Intent.ACTION_SCREEN_ON.equals(action) || Intent.ACTION_USER_PRESENT.equals(action)) {
                PowerManager pm = getSystemService(PowerManager.class);
                if (pm == null || pm.isInteractive()) applySuspended(false);
            }
        }
    };
    static String state() { return surfaceState; }

    @Override public void onCreate() {
        super.onCreate();
        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_USER_PRESENT);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(screenReceiver, filter);
        receiverRegistered = true;
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "World 悬浮面板", NotificationManager.IMPORTANCE_LOW));
        PendingIntent close = PendingIntent.getService(this, NOTICE,
                new Intent(this, WorldOverlayService.class).setAction(CLOSE),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, NOTICE, getPackageManager().getLaunchIntentForPackage(getPackageName()),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_milkcoo)
                .setContentTitle("Tina · World 悬浮面板").setContentText("仅显示你打开的页面 · 可随时关闭")
                .setContentIntent(open).setOngoing(true).addAction(new Notification.Action.Builder(null, "关闭面板", close).build()).build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTICE, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTICE, notification);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || CLOSE.equals(intent.getAction())) { closePanel(); stopSelf(); return START_NOT_STICKY; }
        String url = intent.getStringExtra("url");
        if (!Settings.canDrawOverlays(this) || !WorldPanelActivity.allowedUrl(url)) {
            surfaceState = Settings.canDrawOverlays(this) ? "invalid_url" : "needs_permission";
            stopForeground(true); stopSelf(); return START_NOT_STICKY;
        }
        closePanel();
        try {
            windows = getSystemService(WindowManager.class);
            int screenWidth = getResources().getDisplayMetrics().widthPixels;
            int width = Math.min(WorldPanelActivity.dp(this, 300), screenWidth);
            int height = WorldPanelActivity.dp(this, 300);
            layout = new WindowManager.LayoutParams(width, height, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                    PixelFormat.TRANSLUCENT);
            layout.gravity = Gravity.BOTTOM | Gravity.START; layout.x = WorldPanelActivity.dp(this, 12); layout.y = WorldPanelActivity.dp(this, 64);
            panel = new LinearLayout(this); panel.setOrientation(LinearLayout.VERTICAL); panel.setBackgroundColor(Color.argb(235, 20, 27, 39));
            LinearLayout handle = new LinearLayout(this); handle.setGravity(Gravity.CENTER_VERTICAL);
            TextView title = new TextView(this); title.setText(intent.getStringExtra("title"));
            title.setPadding(WorldPanelActivity.dp(this, 12), 0, 0, 0); title.setTextColor(Color.rgb(231, 239, 249));
            title.setTextSize(13); title.setSingleLine(); title.setEllipsize(TextUtils.TruncateAt.END);
            handle.addView(title, new LinearLayout.LayoutParams(0, WorldPanelActivity.dp(this, 40), 1));
            Button close = new Button(this); close.setText("×"); close.setContentDescription("关闭 World 悬浮面板");
            close.setOnClickListener(view -> { closePanel(); stopSelf(); });
            handle.addView(close, new LinearLayout.LayoutParams(WorldPanelActivity.dp(this, 48), WorldPanelActivity.dp(this, 40)));
            handle.setOnTouchListener(new View.OnTouchListener() {
                float startX, startY; int x, y;
                @Override public boolean onTouch(View view, MotionEvent event) {
                    if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                        startX = event.getRawX(); startY = event.getRawY(); x = layout.x; y = layout.y; return true;
                    }
                    if (event.getActionMasked() == MotionEvent.ACTION_MOVE) {
                        int availableWidth = getResources().getDisplayMetrics().widthPixels - layout.width;
                        int availableHeight = getResources().getDisplayMetrics().heightPixels - layout.height;
                        layout.x = Math.max(0, Math.min(availableWidth, x + Math.round(event.getRawX() - startX)));
                        layout.y = Math.max(0, Math.min(availableHeight, y - Math.round(event.getRawY() - startY)));
                        if (panel != null) windows.updateViewLayout(panel, layout);
                        return true;
                    }
                    return event.getActionMasked() == MotionEvent.ACTION_UP;
                }
            });
            panel.addView(handle);
            web = new WebView(this);
            WorldPanelActivity.configureWebView(web, url, intent.getStringExtra("bridge_token"));
            panel.addView(web, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1));
            windows.addView(panel, layout);
            WorldPanelActivity.loadPanel(web, url, intent.getStringExtra("bridge_token")); surfaceState = "open";
            PowerManager pm = getSystemService(PowerManager.class);
            suspended = false;
            if (pm != null && !pm.isInteractive()) applySuspended(true);
        } catch (Exception unavailable) {
            closePanel(); surfaceState = "unavailable"; stopForeground(true); stopSelf();
        }
        return START_NOT_STICKY;
    }

    private void applySuspended(boolean suspend) {
        if (suspended == suspend) return;
        suspended = suspend;
        if (panel != null) panel.setVisibility(suspend ? View.GONE : View.VISIBLE);
        if (web != null) {
            if (suspend) web.onPause();
            else web.onResume();
        }
    }

    private void closePanel() {
        suspended = false;
        if (web != null) {
            if (web.getParent() instanceof ViewGroup) ((ViewGroup) web.getParent()).removeView(web);
            web.onPause(); web.stopLoading(); web.destroy(); web = null;
        }
        if (panel != null && windows != null) { try { windows.removeView(panel); } catch (Exception ignored) { } panel = null; }
        surfaceState = "closed";
    }
    @Override public void onDestroy() {
        if (receiverRegistered) { try { unregisterReceiver(screenReceiver); } catch (RuntimeException ignored) { } receiverRegistered = false; }
        closePanel(); stopForeground(true); super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
