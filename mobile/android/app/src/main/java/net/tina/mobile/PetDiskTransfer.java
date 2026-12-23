package net.tina.mobile;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/** Bounded chunks, durable partial files and content identity, shared by both transports. */
final class PetDiskTransfer {
    static final int CHUNK = 1024 * 1024;
    static final long IDLE_MS = 90_000;
    static final long CHECK_TTL_NS = 6L * 3600L * 1_000_000_000L;
    static final class Chunk {
        boolean pending; long received, offset, total; String revision, sha256, mime; byte[] data;
    }
    static final class Entry {
        final File file; final String mime; final String revision;
        Entry(File file, String mime) { this(file, mime, ""); }
        Entry(File file, String mime, String revision) {
            this.file = file;
            this.mime = mime;
            this.revision = revision == null ? "" : revision;
        }
    }
    static class PermanentFailure extends IOException { PermanentFailure(String message) { super(message); } }
    static class ChangedFailure extends IOException { ChangedFailure() { super("PET_TRANSFER_CHANGED"); } }
    interface Fetch { Chunk get(long offset, String revision) throws Exception; }
    private final File directory;
    private final ConcurrentHashMap<String, Object> locks = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> checked = new ConcurrentHashMap<>();
    final AtomicInteger active = new AtomicInteger();
    volatile long lastProgress = System.nanoTime();
    volatile long transferred;
    private volatile boolean closed;
    PetDiskTransfer(File directory) { this.directory = directory; }
    boolean progressing() { return active.get() > 0 && (System.nanoTime()-lastProgress)/1_000_000 < IDLE_MS; }
    void clearChecked() { checked.clear(); }
    void invalidatePath(String path) {
        try { checked.remove(hash(path.getBytes(StandardCharsets.UTF_8))); }
        catch (Exception ignored) { }
    }
    void close() { closed = true; }
    Entry get(String path, Fetch fetch) throws Exception {
        for (int attempt=0;;attempt++) {
            try { return getOnce(path,fetch); }
            catch (ChangedFailure changed) { if(attempt>=2)throw changed; }
        }
    }
    private Entry getOnce(String path, Fetch fetch) throws Exception {
        String key = hash(path.getBytes(StandardCharsets.UTF_8));
        synchronized (locks.computeIfAbsent(key, ignored -> new Object())) {
            if (closed) throw new InterruptedException();
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("PET_DISK_UNAVAILABLE");
            File part = new File(directory,key+".part"), file = new File(directory,key+".asset"), meta = new File(directory,key+".meta");
            String savedRevision = "", savedMime = ""; long savedTotal = -1;
            if (meta.isFile()) try (DataInputStream in = new DataInputStream(new FileInputStream(meta))) {
                savedRevision=in.readUTF(); savedMime=in.readUTF(); savedTotal=in.readLong();
            } catch (IOException ignored) { savedRevision=""; }
            long now = System.nanoTime();
            Long verifiedAt = checked.get(key);
            if (verifiedAt != null && file.isFile() && file.length()==savedTotal && now-verifiedAt<CHECK_TTL_NS)
                return new Entry(file,savedMime,savedRevision);
            active.incrementAndGet(); lastProgress=now;
            try {
                Chunk first = ready(fetch, 0, ""); validate(first,0);
                if (first.revision.equals(savedRevision) && file.isFile() && file.length()==first.total && first.revision.equals(hash(file))) {
                    checked.put(key,System.nanoTime()); return new Entry(file,first.mime,first.revision);
                }
                boolean resume = first.revision.equals(savedRevision) && first.total==savedTotal && part.isFile() && part.length()<=first.total;
                if (!resume) {
                    try (RandomAccessFile out = new RandomAccessFile(part,"rw")) { out.setLength(0); }
                    File temporary = new File(directory,key+".meta.tmp");
                    try (DataOutputStream out = new DataOutputStream(new FileOutputStream(temporary))) {
                        out.writeUTF(first.revision); out.writeUTF(first.mime); out.writeLong(first.total);
                    }
                    move(temporary,meta);
                }
                long offset=part.length();
                try (RandomAccessFile out = new RandomAccessFile(part,"rw")) {
                    out.seek(offset);
                    while(offset < first.total) {
                        if (closed || Thread.currentThread().isInterrupted()) throw new InterruptedException();
                        Chunk chunk=offset==0 ? first : ready(fetch,offset,first.revision);
                        validate(chunk,offset);
                        if (!first.revision.equals(chunk.revision) || first.total!=chunk.total) throw new ChangedFailure();
                        // Only verified chunks advance the durable resume position.
                        out.write(chunk.data); out.getFD().sync(); offset+=chunk.data.length;
                        transferred+=chunk.data.length; lastProgress=System.nanoTime();
                    }
                }
                if (!first.revision.equals(hash(part))) {
                    Files.deleteIfExists(part.toPath()); throw new IOException("PET_DIGEST_MISMATCH");
                }
                move(part,file); checked.put(key,System.nanoTime());
                return new Entry(file,first.mime,first.revision);
            } finally { active.decrementAndGet(); }
        }
    }
    private Chunk ready(Fetch fetch,long offset,String revision) throws Exception {
        long progressedAt=System.nanoTime(), received=-1; int failures=0;
        while (!closed && !Thread.currentThread().isInterrupted()) {
            try {
                Chunk chunk=fetch.get(offset,revision);
                if (!chunk.pending) return chunk;
                if(chunk.received>received) { received=chunk.received; progressedAt=System.nanoTime(); lastProgress=progressedAt; }
            } catch (PermanentFailure | ChangedFailure | InterruptedException e) { throw e; }
            catch (Exception e) { if (++failures>=8) throw e; }
            if((System.nanoTime()-progressedAt)/1_000_000>IDLE_MS) throw new IOException("PET_TRANSFER_STALLED");
            Thread.sleep(failures>0 ? Math.min(15000,1000L<<failures) : 1500);
        }
        throw new InterruptedException();
    }
    private static void validate(Chunk c,long offset) throws IOException {
        if (c==null || c.pending || c.offset!=offset || c.total<offset || c.revision==null || !c.revision.matches("[a-f0-9]{64}")
            || c.mime==null || c.mime.length()>256 || c.mime.contains("\r") || c.mime.contains("\n") || c.data==null
            || c.data.length!=Math.min(CHUNK,c.total-offset) || !hash(c.data).equals(c.sha256)) throw new IOException("PET_CHUNK_INVALID");
    }
    private static void move(File from, File to) throws IOException {
        try { Files.move(from.toPath(),to.toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING); }
        catch(AtomicMoveNotSupportedException e) { Files.move(from.toPath(),to.toPath(),StandardCopyOption.REPLACE_EXISTING); }
    }
    static String hash(byte[] bytes) {
        try { return hex(MessageDigest.getInstance("SHA-256").digest(bytes)); } catch(Exception e) { throw new IllegalStateException(e); }
    }
    static String hash(File file) throws Exception {
        MessageDigest digest=MessageDigest.getInstance("SHA-256");
        try(InputStream in=new FileInputStream(file)) { byte[] bytes=new byte[65536]; int n; while((n=in.read(bytes))!=-1) digest.update(bytes,0,n); }
        return hex(digest.digest());
    }
    private static String hex(byte[] digest) { StringBuilder b=new StringBuilder(); for(byte v:digest)b.append(String.format(java.util.Locale.ROOT,"%02x",v)); return b.toString(); }
}
