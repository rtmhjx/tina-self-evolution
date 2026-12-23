package net.tina.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.file.Files;

/** Normalize large camera images and EXIF orientation before queueing a JPEG. */
final class CapturedPhoto {
    private CapturedPhoto() {}
    static byte[] prepare(File file) throws Exception {
        if (!file.isFile() || file.length() < 4) throw new IllegalArgumentException("EMPTY_PHOTO");
        BitmapFactory.Options bounds = new BitmapFactory.Options(); bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || !"image/jpeg".equals(bounds.outMimeType)) throw new IllegalArgumentException("INVALID_PHOTO");
        int orientation = new ExifInterface(file.getAbsolutePath()).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        if (file.length() <= MediaStore.LIMIT && orientation == ExifInterface.ORIENTATION_NORMAL) return Files.readAllBytes(file.toPath());
        BitmapFactory.Options opts = new BitmapFactory.Options(); opts.inSampleSize = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / opts.inSampleSize > 2560) opts.inSampleSize *= 2;
        Bitmap image = BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
        if (image == null) throw new IllegalArgumentException("INVALID_PHOTO");
        Bitmap corrected = image;
        try {
            Matrix matrix = new Matrix();
            switch (orientation) {
                case ExifInterface.ORIENTATION_ROTATE_90: matrix.postRotate(90); break;
                case ExifInterface.ORIENTATION_ROTATE_180: matrix.postRotate(180); break;
                case ExifInterface.ORIENTATION_ROTATE_270: matrix.postRotate(270); break;
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.postScale(-1, 1); break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.postScale(1, -1); break;
                case ExifInterface.ORIENTATION_TRANSPOSE: matrix.postRotate(90); matrix.postScale(-1, 1); break;
                case ExifInterface.ORIENTATION_TRANSVERSE: matrix.postRotate(270); matrix.postScale(-1, 1); break;
                default: break;
            }
            if (!matrix.isIdentity()) corrected = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), matrix, true);
            for (int quality : new int[]{90, 80, 70, 55}) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                if (!corrected.compress(Bitmap.CompressFormat.JPEG, quality, out)) throw new IllegalStateException("PHOTO_ENCODE_FAILED");
                if (out.size() <= MediaStore.LIMIT) return out.toByteArray();
            }
            throw new IllegalArgumentException("PHOTO_TOO_LARGE");
        } finally { if (corrected != image) corrected.recycle(); image.recycle(); }
    }
}
