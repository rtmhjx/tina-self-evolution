package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.Toast;
import java.util.function.BooleanSupplier;

/** Local, explicitly confirmed navigation association. It neither grants server ownership nor sends messages. */
public final class OwnerConversationBridge {
    public static final String ACTION = "net.tina.mobile.OPEN_OWNER_CONVERSATION";
    public static final String PROFILE = "owner_profile";
    private OwnerConversationBridge() { }
    public static String scopeStamp(Context context) {
        Settings settings = new Settings(context);
        try {
            Settings.Connection connection = settings.connection();
            if (connection.cloudDock) {
                return OwnerConversationRoute.stamp(settings.mainTarget(), settings.endpoint(), "cloud:" + connection.cloudBotId());
            }
            String credential = connection.credential();
            return credential.isEmpty() ? "" : OwnerConversationRoute.stamp(settings.mainTarget(), settings.endpoint(), credential);
        } catch (Exception unavailable) { return ""; }
    }
    private static SharedPreferences bindings(Context context) { return context.getSharedPreferences("owner_conversation_bindings", Context.MODE_PRIVATE); }
    public static boolean isBound(Context context, String server, String human, String bot) {
        try {
            String identity = OwnerConversationRoute.identity(server, human, bot), profile = scopeStamp(context);
            return OwnerConversationRoute.resolve("owner", identity, identity, bindings(context).getString(identity, ""), profile)
                    == OwnerConversationRoute.Destination.OWNER;
        } catch (IllegalArgumentException invalid) { return false; }
    }
    public static void open(Activity activity, String server, String human, String bot, BooleanSupplier isCurrent) {
        final String identity, profile = scopeStamp(activity);
        try { identity = OwnerConversationRoute.identity(server, human, bot); }
        catch (IllegalArgumentException invalid) { toast(activity, "请先登录星邮人类账号并选择自己的 Bot"); return; }
        if (!isCurrent.getAsBoolean()) return;
        Settings settings = new Settings(activity);
        if (profile.isEmpty() || settings.endpoint().isEmpty()) { toast(activity, "请先在设置中连接自己的 Bot"); return; }
        if (isBound(activity, server, human, bot)) { launch(activity, profile, isCurrent); return; }
        new AlertDialog.Builder(activity).setTitle("关联拥有者对话")
                .setMessage("星邮账号 " + human + " · Bot " + bot + "\n当前私人通道：" + settings.mainTarget() + "\n" + settings.endpoint()
                        + "\n\n确认这只 Bot 对应当前私人通道后，再关联。此操作只保存手机导航对应，不改变服务器拥有权，也不会发送消息。")
                .setNegativeButton("取消", null).setPositiveButton("关联并打开", (dialog, which) -> {
                    if (!isCurrent.getAsBoolean() || !profile.equals(scopeStamp(activity))) { toast(activity, "账号或连接已改变，请重新打开"); return; }
                    if (!bindings(activity).edit().putString(identity, profile).commit()) { toast(activity, "关联未保存"); return; }
                    launch(activity, profile, isCurrent);
                }).show();
    }
    private static void launch(Activity activity, String profile, BooleanSupplier current) {
        if (!current.getAsBoolean() || !profile.equals(scopeStamp(activity))) return;
        activity.startActivity(new Intent(activity, MainActivity.class).setAction(ACTION).putExtra(PROFILE, profile)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
    }
    public static boolean accepts(Context context, Intent intent) {
        return ACTION.equals(intent.getAction()) && !scopeStamp(context).isEmpty() && scopeStamp(context).equals(intent.getStringExtra(PROFILE));
    }
    private static void toast(Context context, String text) { Toast.makeText(context, text, Toast.LENGTH_LONG).show(); }
}
