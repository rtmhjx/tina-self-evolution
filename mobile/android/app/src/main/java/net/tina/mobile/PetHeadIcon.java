package net.tina.mobile;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.os.Handler;
import android.os.Looper;
import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

/** A small local picture of the currently rendered pet, shared by the header and shortcut. */
final class PetHeadIcon {
    private static final int SIZE = 192;
    private static final int YELLOW = Color.rgb(8, 22, 36);
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final CopyOnWriteArrayList<Consumer<Bitmap>> listeners = new CopyOnWriteArrayList<>();
    private static Bitmap cached;
    private static String cachedEndpoint;

    private PetHeadIcon() { }

    /** The picture belongs to the selected host, not to any other connected Coo. */
    static synchronized Bitmap current(Context context) {
        Context app = context.getApplicationContext();
        String endpoint = new Settings(app).endpoint();
        if (cached != null && endpoint.equals(cachedEndpoint)) return cached;
        cachedEndpoint = endpoint;
        Bitmap stored = BitmapFactory.decodeFile(file(app, endpoint).getAbsolutePath());
        // Old builds could persist only the ground shadow from a WebGL pet.
        // A valid portrait must occupy a useful part of the icon, not a thin strip.
        cached = useful(stored) ? stored : fallback(app);
        return cached;
    }

    /** Call on the UI thread; close the subscription when its screen is destroyed. */
    static AutoCloseable observe(Context context, Consumer<Bitmap> listener) {
        listeners.add(listener);
        listener.accept(current(context));
        return () -> listeners.remove(listener);
    }

    /** Rendered pixels contain only our pet WebView; never the underlying user screen. */
    static boolean publish(Context context, String endpoint, Bitmap rendered) {
        if (rendered == null || !endpoint.equals(new Settings(context).endpoint())) return false;
        Context app = context.getApplicationContext();
        Bitmap picture = onYellow(rendered);
        if (!useful(picture)) { picture.recycle(); return false; }
        synchronized (PetHeadIcon.class) { cached = picture; cachedEndpoint = endpoint; }
        File output = file(app, endpoint);
        File temp = new File(output.getParentFile(), output.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            if (picture.compress(Bitmap.CompressFormat.PNG, 100, out)) {
                out.flush();
                java.nio.file.Files.move(temp.toPath(), output.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception ignored) { temp.delete(); }
        MAIN.post(() -> {
            // Pinned shortcuts should follow a changed look even while the chat is closed.
            try { PetHomeShortcut.update(app, picture); } catch (RuntimeException ignored) { }
            for (Consumer<Bitmap> listener : listeners) listener.accept(picture);
        });
        return true;
    }

    private static boolean useful(Bitmap bitmap) {
        if (bitmap == null || bitmap.getWidth() < 32 || bitmap.getHeight() < 32) return false;
        int w = bitmap.getWidth(), h = bitmap.getHeight(), left = w, right = -1, top = h, bottom = -1, count = 0;
        for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
            int c = bitmap.getPixel(x, y);
            if (Color.alpha(c) < 32) continue;
            int diff = Math.abs(Color.red(c) - 8) + Math.abs(Color.green(c) - 22) + Math.abs(Color.blue(c) - 36);
            if (diff < 80) continue;
            left = Math.min(left, x); right = Math.max(right, x);
            top = Math.min(top, y); bottom = Math.max(bottom, y); count++;
        }
        return count >= w * h / 100 && right - left >= w / 5 && bottom - top >= h * 3 / 10;
    }

    private static File file(Context context, String endpoint) {
        try {
            byte[] hash = java.security.MessageDigest.getInstance("SHA-256").digest(endpoint.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder id = new StringBuilder();
            for (int i = 0; i < 12; i++) id.append(String.format(java.util.Locale.ROOT, "%02x", hash[i] & 255));
            return new File(context.getFilesDir(), "pet-icon-" + id + ".png");
        } catch (Exception impossible) { throw new IllegalStateException(impossible); }
    }
    private static Bitmap fallback(Context context) {
        Bitmap source = BitmapFactory.decodeResource(context.getResources(), R.drawable.ic_milkcoo);
        return onYellow(source);
    }
    private static Bitmap onYellow(Bitmap source) {
        Bitmap out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        canvas.drawColor(YELLOW);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        if (source != null) canvas.drawBitmap(source, null, new RectF(0, 0, SIZE, SIZE), paint);
        return out;
    }
}
