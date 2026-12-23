package net.tina.mobile;

/** Avoid repeated network delays for already cached display assets during a short outage. */
final class PetResourceBackoff {
    static final long RETRY_MS = 15_000;
    private volatile long retryAt;

    boolean active(long now) { return now < retryAt; }
    void failed(long now) { retryAt = now + RETRY_MS; }
    void succeeded() { retryAt = 0; }

    boolean useCached(String path, boolean cached, long now) {
        return cached && active(now) && ("/pet".equals(path) || "/figure-frame".equals(path)
                || path.startsWith("/web/") || path.startsWith("/packs/"));
    }
}
