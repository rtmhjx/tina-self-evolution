package net.tina.mobile;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Base64;
import org.json.JSONObject;
import java.io.File;
import java.nio.file.Files;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/** One frame from the existing user-owned capture session; no sampling or upload loop. */
final class NativeCaptureBroker implements NativeSurfaceServer.DeviceAdapter {
    private static final ConcurrentHashMap<String, CompletableFuture<JSONObject>> pending = new ConcurrentHashMap<>();
    private final Context context;
    NativeCaptureBroker(Context context) { this.context = context.getApplicationContext(); }
    @Override public JSONObject capabilities() {
        JSONObject out = json("device_id", new Settings(context).deviceId(),
                "screen", json("state", ScreenCaptureService.active() ? "available" : "needs_permission", "active", ScreenCaptureService.active()),
                "camera", json("state", context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED ? "needs_permission" : CameraCaptureService.active() ? "available" : "unavailable", "active", CameraCaptureService.active()),
                "audio", json("tts", true, "record", false, "relay", true), "notification", true);
        JSONObject location = WoeLocationBridge.capabilitySummary(context);
        if (location != null) {
            try { out.put("location", location); } catch (Exception ignored) { }
        }
        return out;
    }
    @Override public JSONObject invoke(String path, JSONObject request) throws Exception {
        String device = new Settings(context).deviceId();
        if (!device.equals(request.optString("device_id"))) return json("ok", false, "state", "unavailable", "reason", "wrong_device");
        if ("/native/media".equals(path)) {
            String id = request.optString("media_id");
            if (!id.matches("[a-f0-9]{64}")) return json("ok", false, "state", "unavailable");
            File file = new File(context.getFilesDir(), "native-media/" + id + ".jpg");
            if (!file.isFile()) return json("ok", false, "state", "unavailable", "reason", "media_expired");
            return json("ok", true, "state", "succeeded", "media_id", id, "mime", "image/jpeg", "data", Base64.encodeToString(Files.readAllBytes(file.toPath()), Base64.NO_WRAP));
        }
        if ("/native/audio".equals(path) && "status".equals(request.optString("action","status"))) {
            AudioRelayRuntime.Snapshot audio=AudioRelayRuntime.get(context).snapshot();
            return json("ok",true,"state","succeeded","device_id",device,"relay",audio==null?JSONObject.NULL:audio.stats,
                "microphone_permission",context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED,"record_available",false,"tts_available",true);
        }
        if ("/native/audio".equals(path)) return json("ok", false, "state", context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ? "unavailable" : "needs_permission", "reason", "use_audio_relay_or_native_tts", "permission", Manifest.permission.RECORD_AUDIO);
        String source = request.optString("source", "screen");
        if ("location".equals(source)) return WoeLocationBridge.captureOnce(context, request);
        if (!"screen".equals(source) && !"camera".equals(source)) return json("ok", false, "state", "unavailable", "reason", "unsupported_capture_source");
        if ("screen".equals(source) && !ScreenCaptureService.active()) return json("ok", false, "state", "needs_permission", "permission", "android.media.projection", "action", "open_screen_permission");
        if ("camera".equals(source) && context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return json("ok", false, "state", "needs_permission", "permission", Manifest.permission.CAMERA);
        if ("camera".equals(source) && !CameraCaptureService.active()) return json("ok", false, "state", "unavailable", "reason", "camera_session_not_active");
        CompletableFuture<JSONObject> frame = new CompletableFuture<>();
        if (pending.putIfAbsent(source, frame) != null) return json("ok", false, "state", "unavailable", "reason", "capture_busy");
        try { return frame.get(12, TimeUnit.SECONDS); }
        catch (Exception timeout) { return json("ok", false, "state", "unavailable", "reason", "no_frame"); }
        finally { pending.remove(source, frame); }
    }
    static void stopped(String source) {
        CompletableFuture<JSONObject> request = pending.remove(source);
        if(request!=null)request.complete(json("ok",false,"state","unavailable","reason","session_ended"));
    }
    static boolean requested(String source) { return pending.containsKey(source); }
    static void frame(Context context, String source, byte[] bytes, String at) {
        CompletableFuture<JSONObject> receiver = pending.remove(source);
        if (receiver == null) return;
        try {
            String id = MediaStore.digest(bytes);
            File folder = new File(context.getFilesDir(), "native-media");
            if (!folder.isDirectory() && !folder.mkdirs()) throw new IllegalStateException();
            File file = new File(folder, id + ".jpg"); Files.write(file.toPath(), bytes);
            File[] cached=folder.listFiles((dir,name)->name.matches("[a-f0-9]{64}\\.jpg"));
            if(cached!=null && cached.length>32){java.util.Arrays.sort(cached,java.util.Comparator.comparingLong(File::lastModified));for(int i=0;i<cached.length-32;i++)if(!cached[i].equals(file))cached[i].delete();}
            receiver.complete(json("ok", true, "state", "succeeded", "device_id", new Settings(context).deviceId(), "source", source,
                    "captured_at", at, "media_ref", "native-media:" + id, "media_id", id, "mime", "image/jpeg", "sha256", id, "size", bytes.length));
        } catch (Exception failure) { receiver.complete(json("ok", false, "state", "unavailable", "reason", "frame_storage_failed")); }
    }
    static JSONObject json(Object... pairs) {
        JSONObject out = new JSONObject();
        try { for (int i = 0; i < pairs.length; i += 2) out.put(String.valueOf(pairs[i]), pairs[i+1]); }
        catch (Exception impossible) { throw new AssertionError(impossible); } return out;
    }
}
