package net.tina.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.widget.Toast;

/** Requests a fresh system grant for a single user-initiated look. */
public final class PeekConsentActivity extends Activity {
    private static final int CAPTURE = 108;
    static void request(Context context) {
        if (new Settings(context).endpoint().isEmpty()) {
            Toast.makeText(context, "请先连接 Coo", Toast.LENGTH_SHORT).show(); return;
        }
        if (ScreenCaptureService.active()) {
            context.startService(new Intent(context, ScreenCaptureService.class).setAction(ScreenCaptureService.PEEK));
            return;
        }
        try {
            context.startActivity(new Intent(context, PeekConsentActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_MULTIPLE_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS));
        } catch (Exception error) { Toast.makeText(context, "无法打开屏幕授权，请检查悬浮窗权限", Toast.LENGTH_SHORT).show(); }
    }
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) return;
        try {
            MediaProjectionManager manager = (MediaProjectionManager)getSystemService(MEDIA_PROJECTION_SERVICE);
            startActivityForResult(manager.createScreenCaptureIntent(), CAPTURE);
        } catch (Exception error) { Toast.makeText(this, "无法打开屏幕授权", Toast.LENGTH_SHORT).show(); finish(); }
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != CAPTURE) return;
        if (result == RESULT_OK && data != null) {
            Intent service = new Intent(this, ScreenCaptureService.class).setAction(ScreenCaptureService.START)
                    .putExtra(ScreenCaptureService.RESULT, result).putExtra(ScreenCaptureService.DATA, data)
                    .putExtra(ScreenCaptureService.ONE_SHOT, true);
            finish();
            try { startForegroundService(service); }
            catch (Exception error) { Toast.makeText(this, "无法启动看一眼", Toast.LENGTH_SHORT).show(); }
        } else { Toast.makeText(this, "已取消看一眼", Toast.LENGTH_SHORT).show(); finish(); }
    }
}
