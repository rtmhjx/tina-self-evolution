package net.tina.mobile;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/** One-time, hands-on introduction to the Starpost private-chat shortcut. */
final class StarpostOnboarding {
    private static final String PREFS = "starpost_shortcut_guide_v1";
    private static final String STAGE = "stage";
    private static final String INTRO_SHOWN = "intro_shown";
    private static final int READY = 0;
    private static final int OPENED = 1;
    private static final int COMPLETE = 2;
    private static final String OVERLAY_TAG = "starpost-shortcut-guide";

    private StarpostOnboarding() { }

    /** Call after the root and its top-right shortcut have been attached and laid out. */
    static void showIfNeeded(Activity activity, FrameLayout shell, View shortcut, boolean inImportantChat) {
        if (activity.isFinishing() || activity.isDestroyed() || !shortcut.isAttachedToWindow()) return;
        // Do not stack this introduction on top of the existing first-run guide.
        if (!activity.getSharedPreferences("guide_v1", Context.MODE_PRIVATE).getBoolean("complete", false)) return;
        SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int stage = prefs.getInt(STAGE, READY);
        if (stage == COMPLETE) return;
        if (inImportantChat) {
            if (stage == READY) prefs.edit().putInt(STAGE, OPENED).apply();
            if (!prefs.getBoolean(INTRO_SHOWN, false)) showChatIntroduction(activity, prefs);
            return;
        }
        if (stage != READY || shell.findViewWithTag(OVERLAY_TAG) != null) return;
        showShortcutHighlight(activity, shell, shortcut);
    }

    /** Call immediately before the real shortcut changes pages. */
    static void onShortcutClick(Activity activity, boolean inImportantChat) {
        SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int stage = prefs.getInt(STAGE, READY);
        if (!inImportantChat && stage == READY) prefs.edit().putInt(STAGE, OPENED).apply();
        else if (inImportantChat && stage == OPENED) prefs.edit().putInt(STAGE, COMPLETE).apply();
    }

    private static void showShortcutHighlight(Activity activity, FrameLayout shell, View shortcut) {
        int[] shellLocation = new int[2];
        int[] shortcutLocation = new int[2];
        shell.getLocationInWindow(shellLocation);
        shortcut.getLocationInWindow(shortcutLocation);
        int left = shortcutLocation[0] - shellLocation[0];
        int top = shortcutLocation[1] - shellLocation[1];
        int width = shortcut.getWidth();
        int height = shortcut.getHeight();
        if (width <= 0 || height <= 0) return;

        FrameLayout overlay = new FrameLayout(activity);
        overlay.setTag(OVERLAY_TAG);
        overlay.setClickable(true);
        overlay.addView(new HighlightShade(activity, left, top, width, height),
                new FrameLayout.LayoutParams(-1, -1));

        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(activity, 20), dp(activity, 18), dp(activity, 20), dp(activity, 18));
        card.setBackground(round(0xff232622, dp(activity, 18)));
        TextView step = text(activity, "星邮私聊 · 1 / 2", 12, 0xffe6cd68);
        card.addView(step);
        TextView title = text(activity, "点右上角头像", 20, 0xfff8f7f0);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setPadding(0, dp(activity, 10), 0, dp(activity, 8));
        card.addView(title);
        TextView description = text(activity, "这是星邮社交的快捷入口，好友和群聊在这里；与自己的 Bot 对话从主界面进入。", 15, 0xffc9cec8);
        description.setLineSpacing(dp(activity, 3), 1f);
        card.addView(description);
        int cardWidth = Math.min(dp(activity, 310), Math.max(dp(activity, 200), shell.getWidth() - dp(activity, 32)));
        FrameLayout.LayoutParams cardParams = new FrameLayout.LayoutParams(cardWidth, -2, Gravity.TOP | Gravity.END);
        cardParams.topMargin = top + height + dp(activity, 14);
        cardParams.rightMargin = dp(activity, 16);
        overlay.addView(card, cardParams);

        // The hole looks like the real shortcut and forwards its click to that very view.
        View target = new View(activity);
        target.setBackgroundColor(Color.TRANSPARENT);
        target.setContentDescription("打开星邮社交，开始使用引导");
        target.setFocusable(true);
        target.setOnClickListener(v -> {
            if (overlay.getParent() instanceof ViewGroup) ((ViewGroup) overlay.getParent()).removeView(overlay);
            shortcut.performClick();
        });
        FrameLayout.LayoutParams targetParams = new FrameLayout.LayoutParams(width, height);
        targetParams.leftMargin = left;
        targetParams.topMargin = top;
        overlay.addView(target, targetParams);
        shell.addView(overlay, new FrameLayout.LayoutParams(-1, -1));
        target.sendAccessibilityEvent(android.view.accessibility.AccessibilityEvent.TYPE_VIEW_FOCUSED);
    }

    private static void showChatIntroduction(Activity activity, SharedPreferences prefs) {
        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(activity, 24), dp(activity, 22), dp(activity, 24), dp(activity, 18));
        panel.setBackground(round(0xff232622, dp(activity, 22)));
        panel.addView(text(activity, "星邮私聊 · 2 / 2", 12, 0xffe6cd68));
        TextView title = text(activity, "和 Coo 继续聊", 22, 0xfff8f7f0);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setPadding(0, dp(activity, 16), 0, dp(activity, 10));
        panel.addView(title);
        TextView message = text(activity, "如需登录，按网页提示操作；进入「我的 bot」就可以聊天。\n\n想切回之前的页面，再点一次右上角头像。", 15, 0xffc9cec8);
        message.setLineSpacing(dp(activity, 3), 1f);
        panel.addView(message);
        Button done = new Button(activity);
        done.setText("知道了，打开星邮");
        done.setAllCaps(false);
        done.setTextColor(0xff242214);
        done.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        done.setBackground(round(0xffe6cd68, dp(activity, 12)));
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(-1, dp(activity, 48));
        buttonParams.topMargin = dp(activity, 22);
        panel.addView(done, buttonParams);
        done.setOnClickListener(v -> {
            prefs.edit().putBoolean(INTRO_SHOWN, true).apply();
            dialog.dismiss();
        });
        dialog.setContentView(panel);
        dialog.setCanceledOnTouchOutside(false);
        dialog.show();
        if (dialog.getWindow() != null) {
            dialog.getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            dialog.getWindow().setLayout(Math.min(dp(activity, 340), activity.getResources().getDisplayMetrics().widthPixels - dp(activity, 40)), -2);
        }
    }

    private static TextView text(Context context, String value, int sp, int color) {
        TextView text = new TextView(context);
        text.setText(value);
        text.setTextSize(sp);
        text.setTextColor(color);
        return text;
    }

    private static GradientDrawable round(int color, int radius) {
        GradientDrawable background = new GradientDrawable();
        background.setColor(color);
        background.setCornerRadius(radius);
        return background;
    }

    private static int dp(Context context, float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    private static final class HighlightShade extends View {
        private final int left, top, width, height;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        HighlightShade(Context context, int left, int top, int width, int height) {
            super(context);
            this.left = left; this.top = top; this.width = width; this.height = height;
            setLayerType(View.LAYER_TYPE_SOFTWARE, null);
        }

        @Override protected void onDraw(Canvas canvas) {
            canvas.drawColor(0xc9000000);
            paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.CLEAR));
            float radius = dp(getContext(), 14);
            canvas.drawRoundRect(left, top, left + width, top + height, radius, radius, paint);
            paint.setXfermode(null);
        }
    }
}
