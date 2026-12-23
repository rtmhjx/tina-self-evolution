package net.tina.mobile;

import android.content.Context;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Focus belongs to this small window only while the person is writing. */
final class PetChatWindow {
    private final Context context;
    private final WindowManager manager;
    private final java.util.function.Predicate<String> sendMessage;
    private final Settings settings;
    private final MobileRuntime runtime;
    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
    private final android.content.SharedPreferences.OnSharedPreferenceChangeListener voiceMuteListener =
            (prefs, key) -> {
                if (key == null
                        || Settings.KEY_VOICE_ALERT_MUTED.equals(key)
                        || Settings.KEY_VOICE_PROFILE.equals(key)) {
                    main.post(this::refreshVoiceToggle);
                }
            };
    View panel;
    EditText input;
    private Button voiceToggle;
    private Button voiceProfileToggle;
    private CooPalette currentPalette;
    private boolean voiceMuteListening;
    private String draft = "";

    PetChatWindow(Context context, WindowManager manager, java.util.function.Predicate<String> sendMessage) {
        this.context = context; this.manager = manager; this.sendMessage = sendMessage;
        this.settings = new Settings(context);
        this.runtime = MobileRuntime.get(context);
    }
    void show() {
        if (panel != null) { refreshVoiceToggle(); input.requestFocus(); showKeyboard(); return; }
        CooPalette palette = CooAppearance.palette(context);
        currentPalette = palette;
        LinearLayout content = new LinearLayout(context);
        content.setTag("coo-pet-chat-panel"); content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(16), dp(12), dp(16), dp(12));
        GradientDrawable background = new GradientDrawable(); background.setColor(palette.panel);
        background.setCornerRadius(dp(22)); background.setStroke(dp(1), palette.divider);
        content.setBackground(background); content.setElevation(dp(12));

        LinearLayout header = new LinearLayout(context); header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(context); title.setText("和 Coo 说话"); title.setTextSize(16);
        title.setSingleLine(true); title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setTypeface(null, android.graphics.Typeface.BOLD); title.setTextColor(palette.ink);
        title.setGravity(Gravity.CENTER_VERTICAL); header.addView(title, new LinearLayout.LayoutParams(0, dp(42), 1));
        voiceToggle = PetVoiceToggleHelper.create(context, palette, settings, runtime);
        header.addView(voiceToggle, PetVoiceToggleHelper.layoutParams(context, 38));
        voiceProfileToggle = PetVoiceToggleHelper.createVoiceProfileToggle(context, palette, settings, runtime);
        header.addView(voiceProfileToggle, PetVoiceToggleHelper.layoutParams(context, 38));
        Button close = new Button(context); close.setTag("coo-pet-chat-close"); close.setText("×");
        close.setTextSize(22); close.setTextColor(palette.ink); close.setAllCaps(false);
        close.setMinWidth(0); close.setMinimumWidth(0); close.setPadding(0, 0, 0, 0);
        GradientDrawable closeBackground = new GradientDrawable(); closeBackground.setColor(palette.drawer);
        closeBackground.setCornerRadius(dp(22)); close.setBackground(closeBackground);
        close.setContentDescription("关闭输入窗口"); close.setOnClickListener(v -> dismiss(true));
        header.addView(close, new LinearLayout.LayoutParams(dp(44), dp(42))); content.addView(header);

        EditText editor = new EditText(context); editor.setTag("coo-pet-chat-input");
        editor.setTextColor(palette.ink); editor.setHintTextColor(palette.muted); editor.setHint("说点什么…");
        editor.setBackgroundTintList(android.content.res.ColorStateList.valueOf(palette.accent));
        editor.setTextSize(16); editor.setSingleLine(false); editor.setMinLines(1); editor.setMaxLines(4);
        editor.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES |
                android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        editor.setImeOptions(EditorInfo.IME_ACTION_SEND);
        editor.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(16000)});
        editor.setText(draft); editor.setSelection(editor.length()); content.addView(editor);
        Button send = new Button(context); send.setTag("coo-pet-chat-send"); send.setText("发送");
        send.setAllCaps(false); send.setTextColor(palette.onAccent);
        GradientDrawable sendBackground = new GradientDrawable(); sendBackground.setColor(palette.accent);
        sendBackground.setCornerRadius(dp(16)); send.setBackground(sendBackground);
        LinearLayout.LayoutParams sendSize = new LinearLayout.LayoutParams(dp(92), dp(44));
        sendSize.gravity = Gravity.END; sendSize.topMargin = dp(8); content.addView(send, sendSize);
        Runnable submit = () -> {
            String text = editor.getText().toString();
            if (text.trim().isEmpty()) { editor.requestFocus(); return; }
            if (sendMessage.test(text)) { draft = ""; dismiss(false); }
        };
        send.setOnClickListener(v -> submit.run());
        editor.setOnEditorActionListener((v, action, event) -> {
            if (action != EditorInfo.IME_ACTION_SEND) return false;
            submit.run(); return true;
        });
        int width = Math.min(dp(420), context.getResources().getDisplayMetrics().widthPixels - dp(32));
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(Math.max(dp(200), width),
                WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL, PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL; params.y = dp(18);
        params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE | WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE;
        try {
            manager.addView(content, params); panel = content; input = editor;
            if (!voiceMuteListening) {
                settings.registerVoiceMuteListener(voiceMuteListener);
                voiceMuteListening = true;
            }
            refreshVoiceToggle();
            editor.requestFocus(); editor.postDelayed(this::showKeyboard, 150);
        } catch (RuntimeException unavailable) {
            android.widget.Toast.makeText(context, "无法打开小人输入窗口，请检查悬浮窗权限", android.widget.Toast.LENGTH_SHORT).show();
        }
    }
    void appendRecognized(String text) {
        if (text == null || text.trim().isEmpty()) return;
        // Recognition can finish while the floating editor is closed. Keep the result
        // as a draft; only an explicit chat action opens the input window.
        if (panel == null) { draft += text; return; }
        if (input != null) {
            int start = Math.max(0, input.getSelectionStart());
            int end = Math.max(0, input.getSelectionEnd());
            input.getText().replace(Math.min(start, end), Math.max(start, end), text);
            input.setSelection(Math.min(input.length(), Math.min(start, end) + text.length()));
        }
    }
    private void showKeyboard() {
        if (input == null) return;
        InputMethodManager ime = (InputMethodManager)context.getSystemService(Context.INPUT_METHOD_SERVICE);
        if (ime != null) ime.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
    }
    private void refreshVoiceToggle() {
        if (panel == null || currentPalette == null) return;
        if (voiceToggle != null) {
            PetVoiceToggleHelper.applyStyle(voiceToggle, context, currentPalette, settings.voiceAlertMuted());
        }
        if (voiceProfileToggle != null) {
            PetVoiceToggleHelper.applyVoiceProfileStyle(voiceProfileToggle, context, currentPalette, settings.voiceProfile());
        }
    }
    void dismiss(boolean keepDraft) {
        if (voiceMuteListening) {
            settings.unregisterVoiceMuteListener(voiceMuteListener);
            voiceMuteListening = false;
        }
        if (panel == null) return;
        if (keepDraft && input != null) draft = input.getText().toString();
        InputMethodManager ime = (InputMethodManager)context.getSystemService(Context.INPUT_METHOD_SERVICE);
        if (ime != null && input != null) ime.hideSoftInputFromWindow(input.getWindowToken(), 0);
        try { manager.removeView(panel); } catch (RuntimeException ignored) { }
        panel = null; input = null; voiceToggle = null; voiceProfileToggle = null; currentPalette = null;
    }
    private int dp(float value) { return Math.round(value * context.getResources().getDisplayMetrics().density); }
}
