package net.tina.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Loads only visible attachments; audio metadata never needs its full body on a recent World. */
final class MediaPreviewLoader implements AutoCloseable {
    static final class Result {
        final String mime, error;
        final Bitmap image;
        Result(String mime, Bitmap image, String error) { this.mime = mime; this.image = image; this.error = error; }
    }
    interface Listener { void done(Result result); }
    private final MediaStore store;
    private final ExecutorService workers = Executors.newFixedThreadPool(2);
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean closed;

    MediaPreviewLoader(MediaStore store) { this.store = store; }
    void load(Settings.Connection connection, String deviceId, String id, Listener listener) {
        if (closed) return;
        try {
            workers.execute(() -> {
                Result result;
                try { result = read(connection, deviceId, id); }
                catch (Exception | OutOfMemoryError unavailable) { result = new Result(null, null, "附件暂不可用，点击重试"); }
                Result ready = result;
                if (!closed) main.post(() -> { if (!closed) listener.done(ready); });
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) { }
    }
    private Result read(Settings.Connection connection, String device, String id) throws Exception {
        MediaStore.Item item = store.get(connection.endpoint, id);
        String mime;
        if (item != null) mime = item.mime;
        else {
            String query = "?id=" + URLEncoder.encode(id, "UTF-8") + "&device_id=" + URLEncoder.encode(device, "UTF-8");
            JSONObject metadata = request(connection, "/v1/media" + query + "&metadata=1");
            validate(metadata, id, device);
            mime = metadata.getString("mime");
            if (!MediaStore.supported(mime)) throw new IllegalStateException("unsupported media");
            if (mime.startsWith("image/")) {
                // Older Worlds ignore metadata=1 and return the complete attachment.
                JSONObject content = metadata.has("data") ? metadata : request(connection, "/v1/media" + query);
                validate(content, id, device);
                if (!mime.equals(content.getString("mime"))) throw new IllegalStateException("media type changed");
                byte[] bytes = Base64.decode(content.getString("data"), Base64.DEFAULT);
                item = store.put(connection.endpoint, id, mime, bytes, content.getString("sha256"));
            }
        }
        if (!mime.startsWith("image/")) return new Result(mime, null, null);
        if (item == null) throw new IllegalStateException("image missing");
        BitmapFactory.Options bounds = new BitmapFactory.Options(); bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(item.file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new IllegalStateException("image undecodable");
        BitmapFactory.Options options = new BitmapFactory.Options(); options.inSampleSize = 1;
        while (bounds.outWidth / options.inSampleSize > 1280 || bounds.outHeight / options.inSampleSize > 1280) options.inSampleSize *= 2;
        Bitmap image = BitmapFactory.decodeFile(item.file.getAbsolutePath(), options);
        if (image == null) throw new IllegalStateException("image undecodable");
        try {
            int rotation = new ExifInterface(item.file.getAbsolutePath()).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            Matrix matrix = new Matrix();
            switch (rotation) {
                case ExifInterface.ORIENTATION_ROTATE_90: matrix.postRotate(90); break;
                case ExifInterface.ORIENTATION_ROTATE_180: matrix.postRotate(180); break;
                case ExifInterface.ORIENTATION_ROTATE_270: matrix.postRotate(270); break;
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.postScale(-1, 1); break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.postScale(1, -1); break;
                case ExifInterface.ORIENTATION_TRANSPOSE: matrix.postRotate(90); matrix.postScale(-1, 1); break;
                case ExifInterface.ORIENTATION_TRANSVERSE: matrix.postRotate(270); matrix.postScale(-1, 1); break;
                default: break;
            }
            if (!matrix.isIdentity()) { Bitmap corrected = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), matrix, true); if (corrected != image) image.recycle(); image = corrected; }
        } catch (java.io.IOException ignored) { /* A valid image need not carry EXIF. */ }
        return new Result(mime, image, null);
    }
    private static void validate(JSONObject value, String id, String device) throws Exception {
        if (!id.equals(value.getString("id")) || !device.equals(value.getString("device_id"))) throw new IllegalStateException("media source mismatch");
    }
    private static JSONObject request(Settings.Connection connection, String path) throws Exception {
        HttpURLConnection request = CooHttp.open(connection, path);
        try {
            request.setInstanceFollowRedirects(false); request.setConnectTimeout(5000); request.setReadTimeout(10000);
            request.setRequestProperty("Authorization", "Bearer " + connection.token()); request.setRequestProperty("Accept", "application/json");
            if (request.getResponseCode() / 100 != 2) throw new IllegalStateException("media unavailable");
            try (InputStream in = request.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] block = new byte[8192]; int count;
                while ((count = in.read(block)) != -1) {
                    if (out.size() + count > 12_582_912) throw new IllegalStateException("media too large");
                    out.write(block, 0, count);
                }
                return new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
            }
        } finally { request.disconnect(); }
    }
    @Override public void close() { closed = true; workers.shutdownNow(); }
}
