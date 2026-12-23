package net.tina.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.drawable.Icon;

import java.util.Collections;

/** A user-pinned desktop entrance whose image can follow the current pet. */
final class PetHomeShortcut {
    private static final String ID = "current_pet";
    private static final int ICON_SIZE = 192;
    private static final int BACKGROUND = Color.rgb(255, 224, 66);

    private PetHomeShortcut() {}

    static boolean isSupported(Context context) {
        ShortcutManager manager = context.getSystemService(ShortcutManager.class);
        return manager != null && manager.isRequestPinShortcutSupported();
    }

    static boolean hasPinned(Context context) {
        ShortcutManager manager = context.getSystemService(ShortcutManager.class);
        if (manager == null) return false;
        for (ShortcutInfo shortcut : manager.getPinnedShortcuts()) {
            if (ID.equals(shortcut.getId())) return true;
        }
        return false;
    }

    /** Call only in response to the user's request; the launcher asks for confirmation. */
    static boolean requestPin(Activity activity, Bitmap head) {
        ShortcutManager manager = activity.getSystemService(ShortcutManager.class);
        if (manager == null || !manager.isRequestPinShortcutSupported() || !usable(head)) return false;
        return manager.requestPinShortcut(shortcut(activity, head), null);
    }

    /** Update an existing pinned entrance without creating another shortcut. */
    static boolean update(Context context, Bitmap head) {
        ShortcutManager manager = context.getSystemService(ShortcutManager.class);
        if (manager == null || !usable(head) || !hasPinned(context)) return false;
        return manager.updateShortcuts(Collections.singletonList(shortcut(context, head)));
    }

    private static boolean usable(Bitmap bitmap) {
        return bitmap != null && !bitmap.isRecycled() && bitmap.getWidth() > 0 && bitmap.getHeight() > 0;
    }

    private static ShortcutInfo shortcut(Context context, Bitmap head) {
        Intent launch = new Intent(context, MainActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        return new ShortcutInfo.Builder(context, ID)
                .setShortLabel("奶coo")
                .setLongLabel("奶coo · 当前小人")
                .setIntent(launch)
                .setIcon(Icon.createWithAdaptiveBitmap(makeIcon(head)))
                .build();
    }

    private static Bitmap makeIcon(Bitmap head) {
        Bitmap icon = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(icon);
        canvas.drawColor(BACKGROUND);
        // Keep the portrait inside the safe zone so launcher masks cannot crop the face.
        float center = ICON_SIZE / 2f;
        float radius = ICON_SIZE * 0.32f;
        Path clip = new Path();
        clip.addCircle(center, center, radius, Path.Direction.CW);
        canvas.save();
        canvas.clipPath(clip);
        float scale = (2f * radius) / Math.min(head.getWidth(), head.getHeight());
        float width = head.getWidth() * scale;
        float height = head.getHeight() * scale;
        RectF destination = new RectF(center - width / 2f, center - height / 2f,
                center + width / 2f, center + height / 2f);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        canvas.drawBitmap(head, null, destination, paint);
        canvas.restore();
        return icon;
    }
}
