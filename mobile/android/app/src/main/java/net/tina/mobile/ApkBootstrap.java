package net.tina.mobile;

import android.content.Context;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/** Optional, private connection metadata; the Android APK signature does not cover this field. */
final class ApkBootstrap {
    private static final int ID = 0x54434f4f;
    private static final byte[] MAGIC = "APK Sig Block 42".getBytes(StandardCharsets.US_ASCII);
    private static long leLong(byte[] b) { return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getLong(); }
    private static int leInt(byte[] b) { return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getInt(); }
    private static byte[] read(RandomAccessFile f, long offset, int n) throws Exception {
        byte[] bytes = new byte[n]; f.seek(offset); f.readFully(bytes); return bytes;
    }
    static String read(Context context) {
        try (RandomAccessFile apk = new RandomAccessFile(context.getApplicationInfo().sourceDir, "r")) {
            long fileSize = apk.length();
            int tailSize = (int) Math.min(fileSize, 22 + 65535);
            byte[] tail = read(apk, fileSize - tailSize, tailSize);
            int end = -1;
            for (int i = tail.length - 22; i >= 0; i--) {
                if (leInt(Arrays.copyOfRange(tail, i, i + 4)) == 0x06054b50) {
                    int comment = (tail[i + 20] & 255) | ((tail[i + 21] & 255) << 8);
                    if (i + 22 + comment == tail.length) { end = i; break; }
                }
            }
            if (end < 0) return null;
            long central = Integer.toUnsignedLong(leInt(Arrays.copyOfRange(tail, end + 16, end + 20)));
            if (central < 32 || central > fileSize || !Arrays.equals(read(apk, central - 16, 16), MAGIC)) return null;
            long size = leLong(read(apk, central - 24, 8)), start = central - size - 8;
            if (size < 24 || size > 16L * 1024 * 1024 || start < 0 || leLong(read(apk, start, 8)) != size) return null;
            for (long at = start + 8; at < central - 24;) {
                long length = leLong(read(apk, at, 8));
                if (length < 4 || length > central - 24 - at - 8) return null;
                int id = leInt(read(apk, at + 8, 4));
                if (id == ID && length <= 8196) return new String(read(apk, at + 12, (int) length - 4), StandardCharsets.UTF_8);
                at += 8 + length;
            }
        } catch (Exception ignored) { }
        return null;
    }
}
