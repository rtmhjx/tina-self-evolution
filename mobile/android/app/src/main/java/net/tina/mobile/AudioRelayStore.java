package net.tina.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import org.json.JSONObject;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/** Independent durable PCM spool. Pending payloads are never evicted; ACKed copies may be reclaimed. */
public final class AudioRelayStore implements AutoCloseable {
    public static final long MAX_CHUNK_BYTES = 128L * 1024 * 1024, QUOTA_BYTES = 512L * 1024 * 1024;
    private static final Object FILES_LOCK = new Object();
    public static final class ConflictException extends IOException {
        ConflictException() { super("AUDIO_ID_PAYLOAD_CONFLICT"); }
    }
    public static final class Receipt {
        public final String id, sha256;
        public final long bytes;
        public final boolean duplicate;
        Receipt(Entry item, boolean duplicate) { id = item.id; sha256 = item.sha256; bytes = item.bytes; this.duplicate = duplicate; }
        public JSONObject toJson() {
            try { return new JSONObject().put("protocol", "tina-audio/1").put("id", id).put("sha256", sha256).put("bytes", bytes).put("duplicate", duplicate).put("durable", true); }
            catch (Exception impossible) { throw new AssertionError(impossible); }
        }
    }
    public static final class Entry {
        public String id, sha256, state, error, receivedAt, destination;
        public AudioChunk metadata;
        public File file;
        public long bytes, frameCount;
        public boolean payloadPresent;
    }
    private final File directory;
    private final Db helper;
    private final AudioRelaySettings settings;
    private int recoveryIssues;
    public AudioRelayStore(Context context) {
        directory = new File(context.getFilesDir(), "audio-relay-spool");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IllegalStateException("AUDIO_SPOOL_UNAVAILABLE");
        helper = new Db(context); settings = new AudioRelaySettings(context);
        synchronized (FILES_LOCK) { recover(); }
    }
    private static final class Db extends SQLiteOpenHelper {
        Db(Context context) { super(context, "tina-audio-relay-v1.sqlite", null, 1); setWriteAheadLoggingEnabled(true); }
        @Override public void onConfigure(SQLiteDatabase db) { db.execSQL("PRAGMA synchronous=FULL"); }
        @Override public void onCreate(SQLiteDatabase db) {
            db.execSQL("CREATE TABLE chunks(local_seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,metadata TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,frames INTEGER NOT NULL,received_at TEXT NOT NULL,destination TEXT NOT NULL,state TEXT NOT NULL,error TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,payload_present INTEGER NOT NULL DEFAULT 1)");
            db.execSQL("CREATE INDEX chunks_pending ON chunks(destination,state,next_attempt)");
        }
        @Override public void onUpgrade(SQLiteDatabase db, int from, int to) { throw new IllegalStateException("AUDIO_SCHEMA_UNSUPPORTED"); }
    }
    public Receipt accept(AudioChunk metadata, InputStream body, long length) throws IOException {
        if (length < -1 || length > MAX_CHUNK_BYTES) throw new IllegalArgumentException("AUDIO_LENGTH_INVALID");
        String destination = settings.endpoint();
        synchronized (FILES_LOCK) {
            Entry existing = find(metadata.key());
            if (existing == null && new File(directory, metadata.key() + ".json").exists()) {
                recover(); existing = find(metadata.key());
                if (existing == null) throw new IOException("AUDIO_COMMITTED_RECOVERY_REQUIRED");
            }
            if (existing != null) {
                if (!existing.metadata.canonicalJson().equals(metadata.canonicalJson())) throw new ConflictException();
                Digest digest = digest(body, null, length, null);
                if (!existing.sha256.equals(digest.sha) || existing.bytes != digest.bytes) throw new ConflictException();
                verify(existing);
                return new Receipt(existing, true);
            }
            makeSpace(length < 0 ? 0 : length, null);
            File temporary = new File(directory, metadata.key() + "." + UUID.randomUUID() + ".payload.temp");
            boolean manifestCommitted = false;
            try {
                Digest incoming;
                try (FileOutputStream output = new FileOutputStream(temporary)) {
                    incoming = digest(body, output, length, temporary); output.getFD().sync();
                }
                if (!incoming.sha.equals(hash(temporary))) throw new IOException("AUDIO_READBACK_HASH_MISMATCH");
                long frames = AudioPayload.inspect(temporary, metadata);
                makeSpace(incoming.bytes, temporary);
                Entry item = new Entry(); item.id = metadata.key(); item.metadata = metadata; item.sha256 = incoming.sha;
                item.bytes = incoming.bytes; item.frameCount = frames; item.receivedAt = Instant.now().toString();
                item.destination = destination; item.state = "queued"; item.error = ""; item.payloadPresent = true;
                item.file = payload(item.id);
                // The durable manifest names the staged payload, so a crash before rename is recoverable.
                writeManifest(item, temporary.getName()); manifestCommitted = true;
                if (item.file.exists()) {
                    if (item.file.length() != item.bytes || !item.sha256.equals(hash(item.file))) throw new ConflictException();
                    if (!temporary.delete()) throw new IOException("AUDIO_TEMP_CLEANUP_FAILED");
                } else move(temporary, item.file);
                insert(item);
                Entry readback = find(item.id);
                if (readback == null || readback.bytes != item.bytes || !readback.sha256.equals(item.sha256)
                        || !readback.metadata.canonicalJson().equals(metadata.canonicalJson())) throw new IOException("AUDIO_METADATA_READBACK_FAILED");
                verify(readback);
                return new Receipt(readback, false);
            } finally {
                // A committed manifest owns its temp file until successful recovery, even after an IO error.
                if (!manifestCommitted && temporary.exists()) temporary.delete();
            }
        }
    }
    public Entry nextPending(String destination) {
        if (destination == null || destination.isEmpty()) return null;
        synchronized (FILES_LOCK) {
            SQLiteDatabase db = helper.getWritableDatabase(); db.beginTransaction();
            try (Cursor cursor = db.query("chunks", null,
                    "(destination=? OR destination='') AND state IN ('queued','failed') AND next_attempt<=?",
                    new String[]{destination, String.valueOf(System.currentTimeMillis())}, null, null, "local_seq ASC", "1")) {
                if (!cursor.moveToFirst()) { db.setTransactionSuccessful(); return null; }
                Entry item = entry(cursor);
                if (item.destination.isEmpty()) {
                    item.destination = destination;
                    // Persist the first destination in both recovery manifest and DB; never automatically rebind.
                    writeManifest(item, null);
                    ContentValues row = new ContentValues(); row.put("destination", destination);
                    db.update("chunks", row, "id=? AND destination=''", new String[]{item.id});
                }
                db.setTransactionSuccessful(); return item;
            } catch (IOException error) { throw new IllegalStateException("AUDIO_DESTINATION_NOT_SAVED", error); }
            finally { db.endTransaction(); }
        }
    }
    /** Caller invokes this only after validating the server's durable id/hash/length receipt. */
    public void markDelivered(String id) {
        ContentValues row = new ContentValues(); row.put("state", "delivered"); row.put("error", ""); row.put("next_attempt", 0);
        helper.getWritableDatabase().update("chunks", row, "id=?", new String[]{id});
    }
    public void markFailed(String id, String error) {
        SQLiteDatabase db = helper.getWritableDatabase(); db.beginTransaction();
        try (Cursor cursor = db.query("chunks", new String[]{"attempts"}, "id=? AND state!='delivered'", new String[]{id}, null, null, null)) {
            if (cursor.moveToFirst()) {
                int attempts = Math.min(30, cursor.getInt(0) + 1);
                long delay = Math.min(900_000L, 10_000L * (1L << Math.min(10, attempts - 1)));
                ContentValues row = new ContentValues(); row.put("state", "failed"); row.put("attempts", attempts);
                row.put("error", error == null ? "UPLOAD_FAILED" : error.substring(0, Math.min(200, error.length())));
                row.put("next_attempt", System.currentTimeMillis() + delay);
                db.update("chunks", row, "id=? AND state!='delivered'", new String[]{id});
            }
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }
    public void retryFailed() {
        ContentValues row = new ContentValues(); row.put("state", "queued"); row.put("attempts", 0); row.put("next_attempt", 0); row.put("error", "");
        helper.getWritableDatabase().update("chunks", row, "state='failed'", null);
    }
    public List<Entry> recent(int limit) {
        ArrayList<Entry> rows = new ArrayList<>();
        try (Cursor cursor = helper.getReadableDatabase().query("chunks", null, null, null, null, null, "local_seq DESC", String.valueOf(Math.max(1, Math.min(limit, 500))))) {
            while (cursor.moveToNext()) rows.add(entry(cursor));
        }
        return rows;
    }
    public JSONObject stats() {
        try {
            JSONObject result = new JSONObject().put("queued", 0).put("failed", 0).put("delivered", 0)
                    .put("bytes", storageBytes(null)).put("quota_bytes", QUOTA_BYTES).put("max_chunk_bytes", MAX_CHUNK_BYTES).put("recovery_issues", recoveryIssues);
            try (Cursor cursor = helper.getReadableDatabase().rawQuery("SELECT state,COUNT(*) FROM chunks GROUP BY state", null)) {
                while (cursor.moveToNext()) result.put(cursor.getString(0), cursor.getLong(1));
            }
            return result;
        } catch (Exception error) { throw new IllegalStateException("AUDIO_STATS_UNAVAILABLE", error); }
    }
    /** Explicit cleanup or quota pressure removes only server-ACKed copies; dedup tombstones remain. */
    public int deleteDelivered() throws IOException {
        synchronized (FILES_LOCK) { return reclaimDelivered(Long.MAX_VALUE, null); }
    }
    private void makeSpace(long incoming, File excluded) throws IOException {
        long needed = storageBytes(excluded) + incoming - QUOTA_BYTES;
        if (needed > 0) reclaimDelivered(needed, excluded);
        if (storageBytes(excluded) + incoming > QUOTA_BYTES) throw new IOException("AUDIO_SPOOL_QUOTA_PENDING_NOT_DELETED");
    }
    private int reclaimDelivered(long needed, File excluded) throws IOException {
        ArrayList<Entry> candidates = new ArrayList<>(); int count = 0; long freed = 0;
        try (Cursor cursor = helper.getReadableDatabase().query("chunks", null, "state='delivered'", null, null, null, "local_seq ASC")) {
            while (cursor.moveToNext()) candidates.add(entry(cursor));
        }
        for (Entry item : candidates) {
            if (freed >= needed) break;
            if (excluded != null && excluded.equals(item.file)) continue;
            long bytes = item.file.isFile() ? item.file.length() : 0;
            if (!item.payloadPresent && bytes == 0) continue;
            item.payloadPresent = false; writeManifest(item, null);
            ContentValues row = new ContentValues(); row.put("payload_present", 0);
            helper.getWritableDatabase().update("chunks", row, "id=? AND state='delivered'", new String[]{item.id});
            if (item.file.exists() && !item.file.delete()) throw new IOException("AUDIO_ACKED_COPY_CLEANUP_FAILED");
            syncDirectory(); freed += bytes; count++;
        }
        return count;
    }
    private Entry find(String id) {
        try (Cursor cursor = helper.getReadableDatabase().query("chunks", null, "id=?", new String[]{id}, null, null, null)) { return cursor.moveToFirst() ? entry(cursor) : null; }
    }
    private Entry entry(Cursor cursor) {
        try {
            Entry item = new Entry(); item.id = cursor.getString(cursor.getColumnIndexOrThrow("id")); item.file = payload(item.id);
            item.metadata = AudioChunk.parse(new JSONObject(cursor.getString(cursor.getColumnIndexOrThrow("metadata"))));
            item.sha256 = cursor.getString(cursor.getColumnIndexOrThrow("sha256")); item.state = cursor.getString(cursor.getColumnIndexOrThrow("state"));
            item.error = cursor.getString(cursor.getColumnIndexOrThrow("error")); item.receivedAt = cursor.getString(cursor.getColumnIndexOrThrow("received_at"));
            item.destination = cursor.getString(cursor.getColumnIndexOrThrow("destination")); item.bytes = cursor.getLong(cursor.getColumnIndexOrThrow("bytes"));
            item.frameCount = cursor.getLong(cursor.getColumnIndexOrThrow("frames")); item.payloadPresent = cursor.getInt(cursor.getColumnIndexOrThrow("payload_present")) != 0; return item;
        } catch (Exception error) { throw new IllegalStateException("AUDIO_METADATA_CORRUPT", error); }
    }
    private void insert(Entry item) {
        SQLiteDatabase db = helper.getWritableDatabase(); db.beginTransaction();
        try {
            ContentValues row = new ContentValues(); row.put("id", item.id); row.put("metadata", item.metadata.canonicalJson()); row.put("sha256", item.sha256);
            row.put("bytes", item.bytes); row.put("frames", item.frameCount); row.put("received_at", item.receivedAt); row.put("destination", item.destination);
            row.put("state", item.state); row.put("payload_present", item.payloadPresent ? 1 : 0);
            db.insertOrThrow("chunks", null, row); db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }
    private void verify(Entry item) throws IOException {
        if ("delivered".equals(item.state) && !item.payloadPresent) return;
        if (!item.file.isFile() || item.file.length() != item.bytes || !item.sha256.equals(hash(item.file))) throw new IOException("AUDIO_STORED_PAYLOAD_UNAVAILABLE");
    }
    private File payload(String id) {
        if (!id.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("AUDIO_ID_INVALID");
        return new File(directory, id + ".audio");
    }
    private void writeManifest(Entry item, String temporaryName) throws IOException {
        try {
            JSONObject record = new JSONObject().put("id", item.id).put("metadata", item.metadata.toJson()).put("sha256", item.sha256)
                    .put("bytes", item.bytes).put("frames", item.frameCount).put("received_at", item.receivedAt).put("destination", item.destination)
                    .put("state", item.state).put("payload_present", item.payloadPresent).put("temporary", temporaryName == null ? JSONObject.NULL : temporaryName);
            File staging = new File(directory, item.id + ".manifest.temp");
            try (FileOutputStream output = new FileOutputStream(staging)) { output.write(record.toString().getBytes(StandardCharsets.UTF_8)); output.getFD().sync(); }
            JSONObject readback = readJson(staging);
            if (!item.id.equals(readback.getString("id")) || !item.sha256.equals(readback.getString("sha256"))
                    || item.bytes != readback.getLong("bytes") || item.frameCount != readback.getLong("frames")
                    || !item.destination.equals(readback.getString("destination")) || !item.state.equals(readback.getString("state"))
                    || item.payloadPresent != readback.getBoolean("payload_present")
                    || !item.metadata.canonicalJson().equals(AudioChunk.parse(readback.getJSONObject("metadata")).canonicalJson())) throw new IOException("AUDIO_MANIFEST_READBACK_FAILED");
            move(staging, new File(directory, item.id + ".json"));
        } catch (IOException error) { throw error; }
        catch (Exception error) { throw new IOException("AUDIO_MANIFEST_UNAVAILABLE", error); }
    }
    private void recover() {
        File[] files = directory.listFiles(); if (files == null) { recoveryIssues++; return; }
        Set<String> retainedTemps = new HashSet<>(); boolean uncertain = false;
        for (File manifest : files) if (manifest.getName().endsWith(".json")) {
            try {
                JSONObject record = readJson(manifest); AudioChunk meta = AudioChunk.parse(record.getJSONObject("metadata"));
                String id = record.getString("id"), staged = record.isNull("temporary") ? "" : record.optString("temporary", "");
                if (!id.equals(meta.key()) || !manifest.getName().equals(id + ".json")) throw new IOException("AUDIO_RECOVERY_ID_CONFLICT");
                if (!staged.isEmpty()) {
                    if (!staged.startsWith(id + ".") || !staged.endsWith(".payload.temp") || !new File(staged).getName().equals(staged)) throw new IOException("AUDIO_TEMP_PATH_INVALID");
                    retainedTemps.add(staged);
                }
                Entry existing = find(id);
                Entry item = new Entry(); item.id = id; item.metadata = meta; item.sha256 = record.getString("sha256");
                item.bytes = record.getLong("bytes"); item.frameCount = record.getLong("frames"); item.file = payload(id);
                item.receivedAt = record.getString("received_at"); item.destination = record.getString("destination");
                item.state = "delivered".equals(record.optString("state")) ? "delivered" : "queued";
                item.payloadPresent = record.optBoolean("payload_present", true);
                if (existing != null) {
                    if (!existing.sha256.equals(item.sha256) || !existing.metadata.canonicalJson().equals(meta.canonicalJson())) throw new ConflictException();
                    // A durable ACK tombstone is authoritative over an older queued recovery manifest.
                    item = existing;
                }
                if (!item.payloadPresent && "delivered".equals(item.state)) {
                    if (item.file.exists() && !item.file.delete()) throw new IOException("AUDIO_CLEANUP_RETRY_FAILED");
                } else {
                    if (!item.file.exists() && !staged.isEmpty()) {
                        File temp = new File(directory, staged);
                        if (temp.isFile()) move(temp, item.file);
                    }
                    if (existing == null) verify(item);
                    else if (!item.file.isFile() || item.file.length() != item.bytes) throw new IOException("AUDIO_STORED_PAYLOAD_UNAVAILABLE");
                    if (AudioPayload.inspect(item.file, meta) != item.frameCount) throw new IOException("AUDIO_RECOVERY_FRAME_MISMATCH");
                }
                if (existing == null) insert(item);
            } catch (Exception invalid) { uncertain = true; recoveryIssues++; }
        }
        // Preserve unknown final payloads and manifests. Only uncommitted temporary files are disposable.
        if (!uncertain) for (File file : files) if (file.getName().endsWith(".temp") && !retainedTemps.contains(file.getName())) file.delete();
    }
    private static final class Digest { final String sha; final long bytes; Digest(String sha, long bytes) { this.sha = sha; this.bytes = bytes; } }
    private Digest digest(InputStream input, FileOutputStream output, long expected, File staging) throws IOException {
        MessageDigest digest;
        try { digest = MessageDigest.getInstance("SHA-256"); } catch (Exception impossible) { throw new AssertionError(impossible); }
        long bytes = 0, available = QUOTA_BYTES - storageBytes(staging); byte[] buffer = new byte[65536]; int size;
        while ((size = input.read(buffer)) != -1) {
            if (Thread.currentThread().isInterrupted()) throw new IOException("AUDIO_RECEIVE_INTERRUPTED");
            if (size == 0) continue;
            bytes += size;
            if (bytes > MAX_CHUNK_BYTES) throw new IllegalArgumentException("AUDIO_CHUNK_TOO_LARGE");
            if (output != null && bytes > available) { makeSpace(bytes, staging); available = QUOTA_BYTES - storageBytes(staging); }
            digest.update(buffer, 0, size); if (output != null) output.write(buffer, 0, size);
        }
        if (bytes == 0 || (expected >= 0 && bytes != expected)) throw new IllegalArgumentException("AUDIO_BODY_LENGTH_MISMATCH");
        return new Digest(AudioChunk.hex(digest.digest()), bytes);
    }
    private static String hash(File file) throws IOException {
        try (FileInputStream input = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256"); byte[] buffer = new byte[65536]; int size;
            while ((size = input.read(buffer)) != -1) digest.update(buffer, 0, size);
            return AudioChunk.hex(digest.digest());
        } catch (IOException error) { throw error; } catch (Exception impossible) { throw new AssertionError(impossible); }
    }
    private long storageBytes(File excluded) {
        long bytes = 0; File[] files = directory.listFiles();
        if (files != null) for (File file : files) if (!file.equals(excluded) && (file.getName().endsWith(".audio") || file.getName().endsWith(".payload.temp"))) bytes += file.length();
        return bytes;
    }
    private static JSONObject readJson(File file) throws Exception {
        if (file.length() > 98304) throw new IOException("AUDIO_MANIFEST_TOO_LARGE");
        return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
    }
    private void move(File from, File to) throws IOException {
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); syncDirectory();
    }
    private void syncDirectory() throws IOException {
        FileDescriptor descriptor = null;
        try { descriptor = Os.open(directory.getAbsolutePath(), OsConstants.O_RDONLY, 0); Os.fsync(descriptor); }
        catch (ErrnoException error) { throw new IOException("AUDIO_DIRECTORY_SYNC_FAILED", error); }
        finally { if (descriptor != null) try { Os.close(descriptor); } catch (ErrnoException ignored) {} }
    }
    @Override public void close() { helper.close(); }
}
