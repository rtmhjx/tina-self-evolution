package net.tina.mobile;

import android.content.Context;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/** Diagnostic messages only accept fixed labels and numbers, never content or URLs. */
final class DiagnosticLog {
    enum Event {
        APP("应用"), CONNECTION("连接"), REQUEST("请求"), QUEUE("待发队列"), MEDIA("媒体"), CAMERA("摄像头"), SCREEN("屏幕"), PET("小人");
        final String text; Event(String text) { this.text = text; }
    }
    enum Action {
        START("开始"), STOP("停止"), SYNC("同步"), HEALTH("连接检查"), FEED("对话同步"), EVENTS("事件同步"),
        MESSAGE("消息"), MEDIA("媒体"), CAMERA("摄像头"), SCREEN("屏幕"), PET("小人"), FIGURE("角色装载"), OTHER("其他");
        final String text; Action(String text) { this.text = text; }
    }
    enum Result {
        OK("成功"), FAIL("失败"), DENIED("未授权"), STARTED("开始"), STOPPED("停止");
        final String text; Result(String text) { this.text = text; }
    }
    enum Metric {
        NONE(""), HTTP_STATUS("HTTP 状态"), ERROR_CODE("错误码"), COUNT("数量"), BYTES("字节数"), MILLISECONDS("耗时毫秒"),
        TARGET_MATCH("匹配电脑目标"), FIGURE_REASON("角色失败分类"), ERROR_PHASE("失败阶段");
        final String text; Metric(String text) { this.text = text; }
    }
    enum FigureFailure {
        UNKNOWN(0, "原因未分类"), IMAGE_LOAD(1, "图片加载或解码失败"), MODULE_IMPORT(2, "角色模块加载失败"),
        GRAPHICS_CONTEXT(3, "显式图形上下文错误"), GRAPHICS_SHADER(4, "显式图形着色器错误"),
        PACK_API(5, "角色函数或接口异常"), READY_TIMEOUT(6, "角色准备超时"), JS_RUNTIME(7, "角色脚本运行异常"),
        NOT_INSTALLED(8, "所选角色未安装");
        final int code; final String text;
        FigureFailure(int code, String text) { this.code = code; this.text = text; }
        static FigureFailure fromCode(int code) {
            for (FigureFailure reason : values()) if (reason.code == code) return reason;
            return UNKNOWN;
        }
    }

    /** Classify in memory; neither this raw reason nor resource paths enter the log. */
    static FigureFailure classifyFigureFailure(String raw) {
        String reason = raw == null ? "" : raw.substring(0, Math.min(raw.length(), 1024)).toLowerCase(Locale.ROOT);
        if (reason.contains("an image did not load") || reason.contains("failed to load image")
                || reason.contains("图片没加载出来") || reason.contains("圖片沒載入")) return FigureFailure.IMAGE_LOAD;
        if (reason.contains("failed to fetch dynamically imported module") || reason.contains("error loading dynamically imported module")
                || reason.contains("failed to load module script") || reason.contains("importing a module script failed")) return FigureFailure.MODULE_IMPORT;
        if (reason.contains("error creating webgl context") || reason.contains("could not create a webgl context")
                || reason.contains("webgl not supported") || reason.contains("webgl is not supported")
                || reason.contains("webgl context lost") || reason.contains("webgl context creation failed")
                || reason.contains("无法创建webgl") || reason.contains("webgl不可用")) return FigureFailure.GRAPHICS_CONTEXT;
        if (reason.contains("shader compile") || reason.contains("shader compilation") || reason.contains("shader link")
                || reason.contains("error compiling shader") || reason.contains("shader_error")
                || reason.contains("着色器编译失败") || reason.contains("着色器链接失败")) return FigureFailure.GRAPHICS_SHADER;
        if (reason.contains("the figure was not ready within") || (reason.contains("形象") && reason.contains("秒内没有准备好")))
            return FigureFailure.READY_TIMEOUT;
        if (reason.contains("this figure is not installed") || reason.contains("没有装这个形象")) return FigureFailure.NOT_INSTALLED;
        if (reason.contains("is not a function") || reason.contains("the figure has no ")
                || reason.contains("不是函数") || reason.contains("形象没有 ")) return FigureFailure.PACK_API;
        if (reason.startsWith("typeerror:") || reason.startsWith("referenceerror:") || reason.startsWith("syntaxerror:")
                || reason.contains("is not defined") || (reason.contains("cannot access ") && reason.contains("before initialization")))
            return FigureFailure.JS_RUNTIME;
        return FigureFailure.UNKNOWN;
    }
    static final class Snapshot {
        final File file; final String text;
        Snapshot(File file, String text) { this.file = file; this.text = text; }
    }
    private static DiagnosticLog instance;
    static synchronized DiagnosticLog get(Context context) {
        if (instance == null) instance = new DiagnosticLog(context.getApplicationContext());
        return instance;
    }

    private final File directory, shareDirectory;
    private final Context context;
    private final String appVersion;
    private File current;
    private long length;
    private final Map<String, Long> repeated = new HashMap<>();
    private static final long LIMIT = 2L * 1024 * 1024;
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS XXX", Locale.ROOT);

    private DiagnosticLog(Context context) {
        this.context = context.getApplicationContext();
        directory = new File(context.getFilesDir(), "diagnostics");
        shareDirectory = new File(context.getCacheDir(), "diagnostic-share");
        String version = "未知";
        try {
            String candidate = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
            if (candidate != null && candidate.matches("[-A-Za-z0-9.]{1,30}")) version = candidate;
        } catch (Exception ignored) { }
        appVersion = version;
        try {
            if ((!directory.isDirectory() && !directory.mkdirs()) || (!shareDirectory.isDirectory() && !shareDirectory.mkdirs())) return;
            openSegment(); record(Event.APP, Action.START, Result.OK);
        } catch (Exception ignored) { current = null; }
    }
    private void openSegment() throws Exception {
        String stamp = ZonedDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS", Locale.ROOT));
        File next = new File(directory, "奶coo-" + stamp + "-" + UUID.randomUUID().toString().substring(0, 8) + ".txt");
        String header = "奶coo 安卓诊断日志（明文）\n应用版本：" + appVersion + "；Android API：" + Build.VERSION.SDK_INT
                + "\n记录时间、操作结果、错误代码及媒体大小；不记录聊天正文、媒体内容、文件名、地址、连接码或密钥。\n默认不自动发送；开启故障反馈后，新的故障条目会自动提交。\n\n";
        byte[] bytes = header.getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream out = new FileOutputStream(next)) { out.write(bytes); }
        current = next; length = bytes.length;
    }
    synchronized void record(Event event, Action action, Result result) { record(event, action, result, Metric.NONE, 0, false); }
    synchronized void record(Event event, Action action, Result result, Metric metric, long value, boolean throttle) {
        if (current == null) return;
        String key = event.name() + ":" + action.name() + ":" + result.name() + ":" + metric.name() + ":" + value;
        long now = android.os.SystemClock.elapsedRealtime();
        if (throttle) {
            Long last = repeated.get(key);
            if (last != null && now - last < 30_000) return;
            repeated.put(key, now);
        }
        String line = TIME.format(ZonedDateTime.now()) + " | " + event.text + " | " + action.text + " | " + result.text
                + (metric == Metric.NONE ? "" : " | " + metric.text + "=" + value)
                + (event == Event.PET && metric == Metric.ERROR_CODE ? " | " + petErrorLabel(value) : "")
                + (metric == Metric.FIGURE_REASON ? " | " + FigureFailure.fromCode((int) value).text : "")
                + (metric == Metric.ERROR_PHASE ? " | " + (value == 1 ? "中转HTTP接口" : value == 2 ? "电脑端返回结果" : "阶段未分类") : "") + "\n";
        try {
            byte[] bytes = line.getBytes(StandardCharsets.UTF_8);
            if (length + bytes.length > LIMIT) openSegment();
            try (FileOutputStream out = new FileOutputStream(current, true)) { out.write(bytes); }
            length += bytes.length;
            if (result == Result.FAIL) TelemetryReporter.get(context).failure(line);
        } catch (Exception ignored) { /* Diagnostics never stop the main task. */ }
    }
    synchronized void recordRecordingResult(long elapsedMs, int peakAmp, int audioMode, boolean btConnected, boolean silent) {
        if (current == null) return;
        Result result = silent ? Result.FAIL : Result.OK;
        String line = TIME.format(ZonedDateTime.now()) + " | " + Event.MEDIA.text + " | " + Action.STOP.text + " | " + result.text
                + " | 耗时毫秒=" + elapsedMs + " | 录音峰值=" + peakAmp
                + " | 音频模式=" + VoiceAlertPolicy.audioModeName(audioMode) + "(" + audioMode + ")"
                + " | 蓝牙音频=" + (btConnected ? "1" : "0")
                + (silent ? " | 静音拦截=1" : "") + "\n";
        try {
            byte[] bytes = line.getBytes(StandardCharsets.UTF_8);
            if (length + bytes.length > LIMIT) openSegment();
            try (FileOutputStream out = new FileOutputStream(current, true)) { out.write(bytes); }
            length += bytes.length;
            if (result == Result.FAIL) TelemetryReporter.get(context).failure(line);
        } catch (Exception ignored) { /* Diagnostics never stop the main task. */ }
    }
    private static String petErrorLabel(long code) {
        if (code == 1) return "资源连接超时或并发繁忙";
        if (code == 2) return "资源认证失败";
        if (code == 3) return "角色资源不可用";
        if (code == 4) return "角色资源过大";
        if (code == 5) return "角色脚本或渲染异常";
        if (code == 6) return "等待角色就绪超时";
        if (code == 7) return "悬浮窗口创建失败";
        if (code == 8) return "电脑目标角色在手机加载失败";
        return "桌宠加载异常";
    }
    synchronized File[] files() {
        File[] files = directory.listFiles(f -> f.isFile() && f.getName().endsWith(".txt"));
        if (files == null) return new File[0];
        Arrays.sort(files, (a, b) -> b.getName().compareTo(a.getName()));
        return files;
    }
    synchronized Snapshot snapshot(File source) throws Exception {
        if (!Arrays.asList(files()).contains(source)) throw new java.io.FileNotFoundException();
        byte[] original = Files.readAllBytes(source.toPath());
        if (original.length > LIMIT + 4096) throw new java.io.IOException();
        String text = new String(original, StandardCharsets.UTF_8);
        if (!Arrays.equals(text.getBytes(StandardCharsets.UTF_8), original)) throw new java.io.IOException();
        File target = new File(shareDirectory, "coo-diagnostic-" + UUID.randomUUID() + ".txt");
        try (FileOutputStream out = new FileOutputStream(target)) { out.write(original); out.getFD().sync(); }
        if (!Arrays.equals(original, Files.readAllBytes(target.toPath()))) throw new java.io.IOException();
        return new Snapshot(target, text);
    }
    static Action route(String path) {
        if (path.startsWith("/v1/health")) return Action.HEALTH;
        if (path.startsWith("/v1/messages")) return Action.MESSAGE;
        if (path.startsWith("/v1/media")) return Action.MEDIA;
        if (path.startsWith("/v1/feed")) return Action.FEED;
        if (path.startsWith("/v1/coo-events")) return Action.EVENTS;
        if (path.startsWith("/v1/camera/")) return Action.CAMERA;
        if (path.startsWith("/v1/screen")) return Action.SCREEN;
        if (path.startsWith("/v1/pet/")) return Action.PET;
        return Action.OTHER;
    }
}
