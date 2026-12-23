package net.tina.selfevolution.coolink;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/** Captures uncaught crashes to app-private storage so the next launch can display and copy the stack trace. */
final class CrashLog {
  private static final String FILE_NAME = "last_crash.txt";
  private static volatile boolean installed;

  private CrashLog() {}

  static File file(Context c) {
    return new File(c.getApplicationContext().getFilesDir(), FILE_NAME);
  }

  static void install(Context c) {
    if (installed) return;
    installed = true;
    final Context app = c.getApplicationContext();
    final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
    Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
      save(app, "Uncaught on thread " + t.getName(), e);
      if (prev != null) prev.uncaughtException(t, e);
    });
  }

  static String format(Context c, String where, Throwable e) {
    String ver = "unknown";
    try {
      PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
      ver = pi.versionName + " (" + pi.getLongVersionCode() + ")";
    } catch (Exception ignored) {}
    String ts = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    StringWriter sw = new StringWriter();
    PrintWriter pw = new PrintWriter(sw);
    pw.println("CooLink Crash Report");
    pw.println("Time: " + ts);
    pw.println("Version: " + ver);
    pw.println("Device: " + Build.MANUFACTURER + " " + Build.MODEL + " (API " + Build.VERSION.SDK_INT + ")");
    pw.println("Where: " + where);
    pw.println();
    e.printStackTrace(pw);
    pw.flush();
    return sw.toString();
  }

  static String save(Context c, String where, Throwable e) {
    String text = format(c, where, e);
    try (FileOutputStream out = new FileOutputStream(file(c))) {
      out.write(text.getBytes(StandardCharsets.UTF_8));
      out.getFD().sync();
    } catch (IOException ignored) {}
    return text;
  }

  static String read(Context c) {
    File f = file(c);
    if (f.isFile()) {
      try {
        String s = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).trim();
        if (!s.isEmpty()) return s;
      } catch (IOException ignored) {}
    }
    return null;
  }

  static void clear(Context c) {
    File f = file(c);
    if (f.exists()) f.delete();
  }

  /** Optional diagnostic summary from Android 11+ ApplicationExitInfo if no Java stack file was written. */
  static String recentExitSummary(Context c) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null;
    try {
      ActivityManager am = c.getSystemService(ActivityManager.class);
      if (am == null) return null;
      List<ApplicationExitInfo> list = am.getHistoricalProcessExitReasons(c.getPackageName(), 0, 3);
      if (list == null || list.isEmpty()) return null;
      for (ApplicationExitInfo info : list) {
        int r = info.getReason();
        if (r == ApplicationExitInfo.REASON_CRASH || r == ApplicationExitInfo.REASON_CRASH_NATIVE || r == ApplicationExitInfo.REASON_ANR) {
          return "Historical exit: reason=" + r + " desc=" + info.getDescription() + "\n" + info.toString();
        }
      }
    } catch (Throwable ignored) {}
    return null;
  }
}
