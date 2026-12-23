package net.tina.mobile;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.concurrent.ConcurrentHashMap;

/** A version-scoped cache for the selected figure's animation files. */
final class PetAssetCache {
    static final long FRESH_MS = 6L * 60 * 60 * 1000;
    private static final int MAGIC = 0x434F4F31;
    private final File directory;
    private final int maximum;
    private final ConcurrentHashMap<String, Object> locks = new ConcurrentHashMap<>();

    static final class Entry {
        final byte[] bytes;
        final String mime;
        Entry(byte[] bytes, String mime) { this.bytes = bytes; this.mime = mime; }
    }
    interface Loader { Entry load() throws Exception; }

    PetAssetCache(File directory, int maximum) { this.directory = directory; this.maximum = maximum; }

    Entry get(String path, String revision, long now, Loader loader) throws Exception {
        return get(path, revision, now, false, loader);
    }

    Entry get(String path, String revision, long now, boolean preferSaved, Loader loader) throws Exception {
        String key = hash(path + "\n" + revision);
        Object lock = locks.computeIfAbsent(key, ignored -> new Object());
        synchronized (lock) {
            File file = new File(directory, key + ".asset");
            Entry saved = read(file);
            long age = now - file.lastModified();
            // Waiting callers may have captured their clock just before the first
            // caller finished writing the shared entry.
            if (saved != null && (preferSaved || (age >= -5000 && age < FRESH_MS))) return saved;
            try {
                Entry fresh = loader.load();
                if (fresh == null || fresh.bytes == null || fresh.bytes.length == 0 || fresh.bytes.length > maximum ||
                        fresh.mime == null || fresh.mime.isEmpty() || fresh.mime.length() > 256 || fresh.mime.indexOf('\r') >= 0 || fresh.mime.indexOf('\n') >= 0)
                    throw new IllegalStateException("PET_ASSET_INVALID");
                try { write(file, fresh); } catch (Exception cacheUnavailable) { /* A successful fetch remains usable. */ }
                return fresh;
            } catch (Exception unavailable) {
                if (saved != null) return saved;
                throw unavailable;
            }
        }
    }

    private Entry read(File file) {
        if (!file.isFile() || file.length() > maximum + 1024L) return null;
        try (DataInputStream in = new DataInputStream(new FileInputStream(file))) {
            if (in.readInt() != MAGIC) return null;
            String mime = in.readUTF(); int length = in.readInt();
            if (mime.isEmpty() || mime.indexOf('\r') >= 0 || mime.indexOf('\n') >= 0 || length <= 0 || length > maximum) return null;
            byte[] bytes = new byte[length]; in.readFully(bytes);
            if (in.read() != -1) return null;
            return new Entry(bytes, mime);
        } catch (Exception invalid) { return null; }
    }

    private void write(File target, Entry entry) throws Exception {
        File tmp = File.createTempFile("pet-asset-", ".tmp", directory);
        try {
            try (DataOutputStream out = new DataOutputStream(new FileOutputStream(tmp))) {
                out.writeInt(MAGIC); out.writeUTF(entry.mime); out.writeInt(entry.bytes.length); out.write(entry.bytes);
            }
            try { Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); }
            catch (java.nio.file.AtomicMoveNotSupportedException e) { Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING); }
        } finally { if (tmp.exists()) tmp.delete(); }
    }

    private static String hash(String text) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
        StringBuilder value = new StringBuilder();
        for (byte b : digest) value.append(String.format(java.util.Locale.ROOT, "%02x", b));
        return value.toString();
    }
}
