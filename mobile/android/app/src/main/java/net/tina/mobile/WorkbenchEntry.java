package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;

/** No local engine class is linked or started by the companion-only APK. */
final class WorkbenchEntry {
    static void selectTarget(Activity activity, String target) throws Exception {
        Settings settings = new Settings(activity); settings.mainTarget(target);
        if (BuildConfig.LOCAL_WORKBENCH && (!"remote_main".equals(target) || new java.io.File(activity.getFilesDir(),"cortico/host-config.json").isFile())) {
            Class<?> type=Class.forName("net.tina.mobile.ShellRuntime");
            Object runtime=type.getMethod("get",android.content.Context.class).invoke(null,activity);
            if (!"remote_main".equals(target)) type.getMethod("start").invoke(runtime);
        }
        MobileRuntime.get(activity).configurationChanged();
    }
    static void open(Activity activity, String section) {
        if ("local_chat".equals(section) && BuildConfig.LOCAL_WORKBENCH) {
            try { selectTarget(activity,"checkpoint"); activity.startActivity(new Intent(activity,MainActivity.class).putExtra("open_chat",true)); }
            catch(Exception failure){new AlertDialog.Builder(activity).setMessage("本端续聊尚未就绪").setPositiveButton("关闭",null).show();} return;
        }
        if (BuildConfig.LOCAL_WORKBENCH) {
            activity.startActivity(new Intent().setClassName(activity.getPackageName(), "net.tina.mobile.ShellActivity")
                    .putExtra("workbench_section", section));
            return;
        }
        new AlertDialog.Builder(activity).setTitle("选装本端工作台")
                .setMessage("当前是主机版：聊天、小人、相机和读屏直接连接你的 Coo。\n\n需要在手机导入记忆副本、运行本地 World 或使用备用 API 续聊时，可从主机的奶CooApp World 卡片下载“完整工作台 APK”覆盖安装。两个版本同包名、同签名，已有连接和数据保留。")
                .setPositiveButton("明白", null).show();
    }
}
