package net.tina.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.file.Files;
import java.security.MessageDigest;

/** Private durable copies; the media body is never stored in a CursorWindow. */
final class MediaStore extends SQLiteOpenHelper {
    static final int LIMIT = 8 * 1024 * 1024;
    static final class Item { String id, mime, sha; File file; }
    private final File directory;
    private final java.util.function.Function<String, String> storageEndpoint;
    MediaStore(Context context) { this(context, endpoint -> endpoint); }
    MediaStore(Context context, java.util.function.Function<String, String> storageEndpoint) {
        super(context, "coo-media-v1.sqlite", null, 1);
        this.storageEndpoint = storageEndpoint;
        directory = new File(context.getFilesDir(), "coo-media");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IllegalStateException("MEDIA_DIRECTORY_FAILED");
    }
    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE media(endpoint TEXT NOT NULL,id TEXT NOT NULL,mime TEXT NOT NULL,sha TEXT NOT NULL,PRIMARY KEY(endpoint,id))");
    }
    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) { throw new IllegalStateException("MEDIA_UPGRADE_UNSUPPORTED"); }
    private static final java.util.regex.Pattern MIME = java.util.regex.Pattern.compile("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+");
    /** Any well-formed MIME may be stored and transferred, matching the World's rule; it never implies the file is opened automatically. */
    static boolean supported(String mime) {
        return mime != null && mime.length() <= 100 && MIME.matcher(mime).matches();
    }
    /** Types every World version accepts; older Worlds reject other files with a client error. */
    static boolean legacy(String mime) {
        return "image/jpeg".equals(mime) || "image/png".equals(mime) || "image/webp".equals(mime)
                || "audio/mp4".equals(mime) || "audio/mpeg".equals(mime) || "audio/wav".equals(mime) || "audio/x-wav".equals(mime);
    }
    private static final int VALID_AUDIO_DEFAULT_BUFFER_BYTES = 64 * 1024;
    private static final int VALID_AUDIO_MAX_BUFFER_BYTES = 256 * 1024;
    private static final int VALID_AUDIO_MAX_FRAMES = 200_000;
    private static final int FINALIZE_POLL_ROUNDS = 10;
    private static final long FINALIZE_POLL_INTERVAL_MS = 150L;
    private static final long INSTANT_RETRY_DELAY_MS = 80L;

    /** Polls for sealed container convergence on max-duration auto-stops or runs immediate validation. */
    static boolean awaitValidRecordedAudio(File file, boolean allowFinalizeWait) {
        if (file == null) return false;
        if (!allowFinalizeWait) {
            if (validRecordedAudio(file)) return true;
            try {
                Thread.sleep(INSTANT_RETRY_DELAY_MS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
            return validRecordedAudio(file);
        }
        long prevLength = file.isFile() ? file.length() : -1L;
        for (int round = 0; round < FINALIZE_POLL_ROUNDS; round++) {
            try {
                Thread.sleep(FINALIZE_POLL_INTERVAL_MS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
            long currentLength = file.isFile() ? file.length() : -1L;
            if (currentLength > 0L && currentLength == prevLength && validRecordedAudio(file)) {
                return true;
            }
            prevLength = currentLength;
        }
        return false;
    }

    /** Verifies recorded audio containers parse cleanly across every sample through EOF with matching duration. */
    static boolean validRecordedAudio(File file) {
        if (file == null || !file.isFile() || file.length() <= 0 || file.length() > LIMIT) return false;
        android.media.MediaExtractor extractor = new android.media.MediaExtractor();
        boolean hasAudio = false;
        long durationUs = 0L;
        int sampleCount = 0;
        long totalPayloadBytes = 0L;
        long firstSampleTimeUs = -1L;
        long lastSampleTimeUs = -1L;
        boolean reachedEof = false;
        try {
            extractor.setDataSource(file.getAbsolutePath());
            int tracks = extractor.getTrackCount();
            int bufferSize = VALID_AUDIO_DEFAULT_BUFFER_BYTES;
            for (int i = 0; i < tracks; i++) {
                android.media.MediaFormat format = extractor.getTrackFormat(i);
                String mime = format.getString(android.media.MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    hasAudio = true;
                    if (format.containsKey(android.media.MediaFormat.KEY_DURATION)) {
                        try {
                            durationUs = Math.max(durationUs, format.getLong(android.media.MediaFormat.KEY_DURATION));
                        } catch (Exception ignored) { }
                    }
                    if (format.containsKey(android.media.MediaFormat.KEY_MAX_INPUT_SIZE)) {
                        try {
                            int maxInput = format.getInteger(android.media.MediaFormat.KEY_MAX_INPUT_SIZE);
                            if (maxInput > 0) {
                                bufferSize = Math.min(VALID_AUDIO_MAX_BUFFER_BYTES, Math.max(VALID_AUDIO_DEFAULT_BUFFER_BYTES, maxInput));
                            }
                        } catch (Exception ignored) { }
                    }
                    extractor.selectTrack(i);
                    break;
                }
            }
            if (!hasAudio) return false;
            java.nio.ByteBuffer sampleBuffer = java.nio.ByteBuffer.allocate(bufferSize);
            while (sampleCount < VALID_AUDIO_MAX_FRAMES) {
                sampleBuffer.clear();
                int read = extractor.readSampleData(sampleBuffer, 0);
                if (read < 0) {
                    reachedEof = true;
                    break;
                }
                long sampleTimeUs = extractor.getSampleTime();
                if (sampleTimeUs < 0L) {
                    return false;
                }
                if (read > 0) {
                    totalPayloadBytes += read;
                }
                if (firstSampleTimeUs < 0L || sampleTimeUs < firstSampleTimeUs) {
                    firstSampleTimeUs = sampleTimeUs;
                }
                if (sampleTimeUs > lastSampleTimeUs) {
                    lastSampleTimeUs = sampleTimeUs;
                }
                sampleCount++;
                if (!extractor.advance()) {
                    reachedEof = true;
                    break;
                }
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            try { extractor.release(); } catch (Exception ignored) { }
        }
        if (!reachedEof || sampleCount <= 0 || totalPayloadBytes <= 0L) return false;
        if (durationUs <= 0L) {
            android.media.MediaMetadataRetriever retriever = new android.media.MediaMetadataRetriever();
            try {
                retriever.setDataSource(file.getAbsolutePath());
                String hasAudioMeta = retriever.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO);
                String durationMeta = retriever.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION);
                if (!"yes".equalsIgnoreCase(hasAudioMeta) || durationMeta == null) return false;
                long durationMs = Long.parseLong(durationMeta);
                if (durationMs <= 0L) return false;
                durationUs = durationMs * 1000L;
            } catch (Exception ignored) {
                return false;
            } finally {
                try { retriever.release(); } catch (Exception ignored) { }
            }
        }
        if (durationUs <= 0L || firstSampleTimeUs < 0L || lastSampleTimeUs < firstSampleTimeUs) return false;
        long measuredSpanUs = lastSampleTimeUs - firstSampleTimeUs;
        return isDurationSpanConsistent(durationUs, measuredSpanUs, sampleCount);
    }

    /** Enforces bidirectional consistency between declared container duration and observed sample timestamps. */
    static boolean isDurationSpanConsistent(long durationUs, long measuredSpanUs, int sampleCount) {
        if (durationUs <= 0L || measuredSpanUs < 0L || sampleCount <= 0) {
            return false;
        }
        if (durationUs >= 500_000L && sampleCount > 1 && measuredSpanUs <= 0L) {
            return false;
        }
        final long maxAllowedSpanUs;
        if (durationUs < 1_000_000L) {
            maxAllowedSpanUs = Math.max(durationUs * 2L, durationUs + 500_000L);
        } else {
            long scaledUpperUs = durationUs > (Long.MAX_VALUE / 12L)
                    ? (durationUs > (Long.MAX_VALUE - durationUs / 5L) ? Long.MAX_VALUE : durationUs + (durationUs / 5L))
                    : (durationUs * 12L) / 10L;
            long additiveUpperUs = durationUs > (Long.MAX_VALUE - 1_500_000L)
                    ? Long.MAX_VALUE
                    : durationUs + 1_500_000L;
            maxAllowedSpanUs = Math.max(additiveUpperUs, scaledUpperUs);
        }
        if (measuredSpanUs > maxAllowedSpanUs) {
            return false;
        }
        if (durationUs >= 1_000_000L) {
            long minMajorSpanUs = (durationUs / 10L) * 8L + ((durationUs % 10L) * 8L) / 10L;
            boolean coversMajorShare = measuredSpanUs >= minMajorSpanUs;
            boolean withinTailTolerance = durationUs >= 10_000_000L && (durationUs - measuredSpanUs) <= 1_500_000L;
            if (!coversMajorShare && !withinTailTolerance) {
                return false;
            }
        }
        return true;
    }
    static String digest(byte[] bytes) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(bytes); StringBuilder result = new StringBuilder(64);
        for (byte b : hash) result.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
        return result.toString();
    }
    synchronized Item get(String endpoint, String id) {
        endpoint = storageEndpoint.apply(endpoint);
        try (Cursor c = getReadableDatabase().query("media", new String[]{"mime", "sha"}, "endpoint=? AND id=?", new String[]{endpoint,id}, null,null,null)) {
            if (!c.moveToFirst()) return null;
            Item item = new Item(); item.id=id; item.mime=c.getString(0); item.sha=c.getString(1); item.file=new File(directory,item.sha);
            if (!item.file.isFile()) return null;
            return item;
        }
    }
    synchronized Item put(String endpoint, String id, String mime, byte[] bytes, String expectedSha) throws Exception {
        endpoint = storageEndpoint.apply(endpoint);
        if (!supported(mime) || bytes.length < 1 || bytes.length > LIMIT) throw new IllegalArgumentException("MEDIA_UNSUPPORTED");
        String sha = digest(bytes);
        if (expectedSha != null && !sha.equals(expectedSha)) throw new IllegalArgumentException("MEDIA_HASH_MISMATCH");
        // Check the durable identity even when its file is temporarily missing.
        try (Cursor c = getReadableDatabase().query("media",new String[]{"mime","sha"},"endpoint=? AND id=?",new String[]{endpoint,id},null,null,null)) {
            if (c.moveToFirst() && (!c.getString(0).equals(mime) || !c.getString(1).equals(sha))) throw new IllegalStateException("MEDIA_ID_CONFLICT");
        }
        File file = new File(directory, sha);
        if (file.exists()) {
            if (!sha.equals(digest(Files.readAllBytes(file.toPath())))) throw new IllegalStateException("MEDIA_FILE_CORRUPT");
        } else {
            File tmp = File.createTempFile("media-", ".tmp", directory);
            try {
                try (FileOutputStream out = new FileOutputStream(tmp)) { out.write(bytes); out.getFD().sync(); }
                if (!tmp.renameTo(file)) throw new IllegalStateException("MEDIA_SAVE_FAILED");
            } finally { if (tmp.exists()) tmp.delete(); }
        }
        ContentValues row = new ContentValues(); row.put("endpoint",endpoint); row.put("id",id); row.put("mime",mime); row.put("sha",sha);
        getWritableDatabase().insertWithOnConflict("media",null,row,SQLiteDatabase.CONFLICT_IGNORE);
        return get(endpoint,id);
    }
    synchronized boolean hasRows(String endpoint) {
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT 1 FROM media WHERE endpoint=? LIMIT 1", new String[]{endpoint})) {
            return cursor.moveToFirst();
        }
    }
}
