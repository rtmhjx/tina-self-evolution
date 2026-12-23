package net.tina.mobile;

import android.content.Context;
import android.graphics.drawable.GradientDrawable;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.Toast;

/** Shared capsule voice-mute toggle for floating pet chat and voice panels. */
final class PetVoiceToggleHelper {
    static final String TAG = "coo-pet-voice-toggle";
    static final String PROFILE_TAG = "coo-pet-voice-profile-toggle";

    private PetVoiceToggleHelper() {}

    static Button create(Context context, CooPalette palette, Settings settings, MobileRuntime runtime) {
        Button toggle = new Button(context);
        toggle.setTag(TAG);
        toggle.setAllCaps(false);
        toggle.setTextSize(12);
        toggle.setTypeface(null, android.graphics.Typeface.BOLD);
        toggle.setMinWidth(0);
        toggle.setMinimumWidth(0);
        toggle.setMinHeight(0);
        toggle.setMinimumHeight(0);
        toggle.setSingleLine(true);
        toggle.setPadding(dp(context, 8), 0, dp(context, 8), 0);
        applyStyle(toggle, context, palette, settings.voiceAlertMuted());
        toggle.setOnClickListener(v -> {
            VoiceAlertPolicy.VoiceToggleOutcome outcome =
                    VoiceAlertPolicy.computeVoiceToggleOutcome(settings.voiceAlertMuted());
            settings.setVoiceAlertMuted(outcome.nextMuted);
            if (outcome.shouldStopSpeaking) {
                NativeBridgeOwner.stopSpeakingIfRunning();
            }
            applyStyle(toggle, context, palette, outcome.nextMuted);
            MobileService.refreshVoiceMuteUiIfRunning(context);
            if (outcome.shouldSyncCapabilities && runtime != null) {
                runtime.refreshVoiceAlertState();
            }
            Toast.makeText(context, outcome.toastMessage, Toast.LENGTH_SHORT).show();
        });
        return toggle;
    }

    static Button createVoiceProfileToggle(Context context, CooPalette palette, Settings settings, MobileRuntime runtime) {
        Button toggle = new Button(context);
        toggle.setTag(PROFILE_TAG);
        toggle.setAllCaps(false);
        toggle.setTextSize(12);
        toggle.setTypeface(null, android.graphics.Typeface.BOLD);
        toggle.setMinWidth(0);
        toggle.setMinimumWidth(0);
        toggle.setMinHeight(0);
        toggle.setMinimumHeight(0);
        toggle.setSingleLine(true);
        toggle.setPadding(dp(context, 8), 0, dp(context, 8), 0);
        applyVoiceProfileStyle(toggle, context, palette, settings.voiceProfile());
        toggle.setOnClickListener(v -> {
            String next = VoiceAlertPolicy.nextVoiceProfile(settings.voiceProfile());
            settings.setVoiceProfile(next);
            applyVoiceProfileStyle(toggle, context, palette, next);
            MobileService.refreshVoiceMuteUiIfRunning(context);
            if (runtime != null) {
                runtime.syncNativeCapabilitiesNow();
            }
            Toast.makeText(context, VoiceAlertPolicy.voiceProfileToast(next), Toast.LENGTH_SHORT).show();
        });
        return toggle;
    }

    static LinearLayout.LayoutParams layoutParams(Context context, int heightDp) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(context, heightDp));
        lp.rightMargin = dp(context, 6);
        return lp;
    }

    static void applyVoiceProfileStyle(Button toggle, Context context, CooPalette palette, String profile) {
        if (toggle == null || palette == null) return;
        String normalized = VoiceAlertPolicy.normalizeVoiceProfile(profile);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(context, 18));
        bg.setColor(palette.drawer);
        toggle.setText(VoiceAlertPolicy.voiceProfileLabel(normalized));
        if (VoiceAlertPolicy.VOICE_PROFILE_MYSELF.equals(normalized)) {
            toggle.setContentDescription("当前声线 Myself，点按切换为 Tina");
            bg.setStroke(dp(context, 1), palette.accent);
            toggle.setTextColor(palette.accent);
        } else {
            toggle.setContentDescription("当前声线 Tina，点按切换为 Myself");
            bg.setStroke(dp(context, 1), palette.divider);
            toggle.setTextColor(palette.ink);
        }
        toggle.setBackground(bg);
    }

    static void applyStyle(Button toggle, Context context, CooPalette palette, boolean muted) {
        if (toggle == null || palette == null) return;
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(context, 18));
        bg.setColor(palette.drawer);
        if (muted) {
            toggle.setText("🔇 已静音");
            toggle.setContentDescription("发声已静音，点按开启发声");
            bg.setStroke(dp(context, 1), palette.divider);
            toggle.setTextColor(palette.muted);
        } else {
            toggle.setText("🔊 发声开");
            toggle.setContentDescription("发声已开启，点按立即停止并关闭发声");
            bg.setStroke(dp(context, 1), palette.accent);
            toggle.setTextColor(palette.accent);
        }
        toggle.setBackground(bg);
    }

    private static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}