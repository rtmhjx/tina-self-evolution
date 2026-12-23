package net.tina.mobile;

import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.BooleanSupplier;
import java.util.function.Function;

/**
 * Pure Java state machine and serial broadcast coordinator for pet preferences.
 *
 * <p>Lock-order invariant: {@code lock} only guards in-memory state transitions and
 * non-blocking queue submissions ({@link Executor#execute(Runnable)} and
 * {@link PollScheduler}). Network I/O and socket output stream synchronization never
 * execute under {@code lock}, and outbound tasks never acquire {@code lock}.
 */
final class PetPrefsBroadcastCoordinator {
    interface PollScheduler {
        boolean schedule(long generation, long delayMs);
        void cancel();
    }

    static final class PollAttempt {
        final long generation;
        final boolean figureReadySnapshot;
        final String prevSignature;
        final long startStateVersion;
        final long startPublishSeq;

        PollAttempt(long generation, boolean figureReadySnapshot, String prevSignature,
                long startStateVersion, long startPublishSeq) {
            this.generation = generation;
            this.figureReadySnapshot = figureReadySnapshot;
            this.prevSignature = prevSignature;
            this.startStateVersion = startStateVersion;
            this.startPublishSeq = startPublishSeq;
        }
    }

    static final class InitToken {
        final long beforeStateVersion;
        final long beforePublishSeq;

        InitToken(long beforeStateVersion, long beforePublishSeq) {
            this.beforeStateVersion = beforeStateVersion;
            this.beforePublishSeq = beforePublishSeq;
        }
    }

    static final class MutationToken {
        final long opVersion;
        final long startPublishSeq;

        MutationToken(long opVersion, long startPublishSeq) {
            this.opVersion = opVersion;
            this.startPublishSeq = startPublishSeq;
        }
    }

    static final class JoinResult {
        final boolean needsImmediateRefresh;

        JoinResult(boolean needsImmediateRefresh) {
            this.needsImmediateRefresh = needsImmediateRefresh;
        }
    }

    private final Object lock = new Object();
    private final Executor outbound;
    private final Function<String, Runnable> broadcastTaskFactory;
    private final BooleanSupplier hasViewers;
    private final PollScheduler scheduler;

    private long prefsPollGeneration;
    private long prefsStateVersion;
    private long latestMutationVersion;
    private long publishSeq;
    private boolean prefsPollRunning;
    private boolean prefsRefreshPending;
    private boolean hasScheduledPoll;
    private boolean zeroDelayPollPending;
    private boolean mutationInFlight;
    private boolean figureReady;
    private boolean suspended;
    private boolean closed;
    private String lastBroadcastPrefsSignature;
    private int unchangedPrefsStreak;

    PetPrefsBroadcastCoordinator(
            Executor outbound,
            Function<String, Runnable> broadcastTaskFactory,
            BooleanSupplier hasViewers,
            PollScheduler scheduler) {
        this.outbound = Objects.requireNonNull(outbound, "outbound");
        this.broadcastTaskFactory = Objects.requireNonNull(broadcastTaskFactory, "broadcastTaskFactory");
        this.hasViewers = Objects.requireNonNull(hasViewers, "hasViewers");
        this.scheduler = Objects.requireNonNull(scheduler, "scheduler");
    }

    static long computePollIntervalMs(boolean figureReady, int unchangedStreak) {
        if (!figureReady || unchangedStreak <= 0) return 30_000L;
        return unchangedStreak == 1 ? 60_000L : 120_000L;
    }

    void setFigureReady(boolean ready) {
        synchronized (lock) {
            figureReady = ready;
        }
    }

    void schedulePoll(long delayMs) {
        synchronized (lock) {
            schedulePollLocked(delayMs);
        }
    }

    void refreshNow() {
        synchronized (lock) {
            prefsStateVersion++;
            unchangedPrefsStreak = 0;
            lastBroadcastPrefsSignature = null;
            if (closed || suspended || !hasViewers.getAsBoolean()) return;
            if (prefsPollRunning) {
                prefsRefreshPending = true;
                return;
            }
            schedulePollLocked(0L);
        }
    }

    void setSuspended(boolean value, long elapsedSinceSnapshotMs) {
        synchronized (lock) {
            suspended = value;
            if (value) {
                cancelPollLocked();
                prefsRefreshPending = false;
                return;
            }
            prefsStateVersion++;
            unchangedPrefsStreak = 0;
            lastBroadcastPrefsSignature = null;
            if (!closed && hasViewers.getAsBoolean()) {
                long delay = (elapsedSinceSnapshotMs < 0L || elapsedSinceSnapshotMs >= 15_000L)
                        ? 0L
                        : Math.max(1000L, 30_000L - elapsedSinceSnapshotMs);
                if (prefsPollRunning) {
                    if (delay == 0L) prefsRefreshPending = true;
                    else schedulePollLocked(delay);
                } else {
                    schedulePollLocked(delay);
                }
            }
        }
    }

    void invalidateCache() {
        synchronized (lock) {
            prefsStateVersion++;
            unchangedPrefsStreak = 0;
            lastBroadcastPrefsSignature = null;
            if (prefsPollRunning && !closed && !suspended && hasViewers.getAsBoolean()) {
                prefsRefreshPending = true;
            }
        }
    }

    PollAttempt beginPoll(long gen) {
        synchronized (lock) {
            if (closed || gen != prefsPollGeneration) return null;
            hasScheduledPoll = false;
            zeroDelayPollPending = false;
            if (suspended) return null;
            prefsPollRunning = true;
            prefsRefreshPending = false;
            return new PollAttempt(
                    gen,
                    figureReady,
                    lastBroadcastPrefsSignature,
                    prefsStateVersion,
                    publishSeq);
        }
    }

    boolean finishPollAndPublish(PollAttempt attempt, boolean fetchSucceeded, String signature, String payloadJson) {
        if (attempt == null) return false;
        synchronized (lock) {
            prefsPollRunning = false;
            if (closed || suspended) {
                prefsRefreshPending = false;
                return false;
            }
            boolean viewersPresent = hasViewers.getAsBoolean();
            if (prefsRefreshPending || attempt.generation != prefsPollGeneration) {
                boolean hadPendingRefresh = prefsRefreshPending;
                prefsRefreshPending = false;
                if (hadPendingRefresh) {
                    unchangedPrefsStreak = 0;
                    lastBroadcastPrefsSignature = null;
                    if (viewersPresent) schedulePollLocked(0L);
                }
                return false;
            }
            if (attempt.startStateVersion != prefsStateVersion) {
                unchangedPrefsStreak = 0;
                lastBroadcastPrefsSignature = null;
                if (viewersPresent) schedulePollLocked(0L);
                return false;
            }
            if (attempt.startPublishSeq != publishSeq) {
                if (!hasScheduledPoll) {
                    schedulePollLocked(viewersPresent ? computePollIntervalMs(figureReady, unchangedPrefsStreak) : 30_000L);
                }
                return false;
            }
            if (!viewersPresent) {
                unchangedPrefsStreak = 0;
                schedulePollLocked(30_000L);
                return false;
            }
            if (!fetchSucceeded || signature == null || payloadJson == null) {
                unchangedPrefsStreak = 0;
                schedulePollLocked(30_000L);
                return false;
            }
            boolean unchanged = signature.equals(attempt.prevSignature)
                    && signature.equals(lastBroadcastPrefsSignature);
            if (attempt.figureReadySnapshot && unchanged) {
                unchangedPrefsStreak = Math.min(2, unchangedPrefsStreak + 1);
            } else {
                unchangedPrefsStreak = 0;
            }
            boolean shouldBroadcast = !attempt.figureReadySnapshot || !unchanged;
            long nextDelay = computePollIntervalMs(figureReady, unchangedPrefsStreak);
            schedulePollLocked(nextDelay);
            if (!shouldBroadcast) {
                return false;
            }
            return enqueueBroadcastLocked(signature, payloadJson);
        }
    }

    MutationToken beginMutation() {
        synchronized (lock) {
            long opVersion = ++prefsStateVersion;
            latestMutationVersion = opVersion;
            mutationInFlight = true;
            unchangedPrefsStreak = 0;
            lastBroadcastPrefsSignature = null;
            return new MutationToken(opVersion, publishSeq);
        }
    }

    boolean publishMutation(MutationToken token, String signature, String payloadJson, boolean scheduleNextPoll) {
        Objects.requireNonNull(token, "token");
        synchronized (lock) {
            if (closed) {
                return false;
            }
            if (token.opVersion == latestMutationVersion) {
                mutationInFlight = false;
            }
            if (signature == null || payloadJson == null || prefsRefreshPending) {
                return false;
            }
            if (token.opVersion != prefsStateVersion) {
                // If no newer mutation superseded this one, avoid losing a slow POST that completed
                // after an interleaved 0ms refresh already ran; never enqueue stale read-back directly
                // and never overwrite an already-queued 0ms refresh.
                if (token.opVersion == latestMutationVersion
                        && !suspended
                        && hasViewers.getAsBoolean()
                        && !zeroDelayPollPending) {
                    unchangedPrefsStreak = 0;
                    lastBroadcastPrefsSignature = null;
                    if (prefsPollRunning) {
                        prefsRefreshPending = true;
                    } else {
                        schedulePollLocked(0L);
                    }
                }
                return false;
            }
            if (token.startPublishSeq != publishSeq) {
                // A concurrent poll published during this mutation; refuse to enqueue our read-back
                // (preventing B -> A regression) and force an unsuppressed 0ms refresh instead.
                unchangedPrefsStreak = 0;
                lastBroadcastPrefsSignature = null;
                if (!hasViewers.getAsBoolean()) {
                    prefsStateVersion++;
                } else if (!suspended) {
                    if (prefsPollRunning) {
                        prefsRefreshPending = true;
                    } else {
                        schedulePollLocked(0L);
                    }
                }
                return false;
            }
            if (!hasViewers.getAsBoolean()) {
                // Bump version so a concurrently joining viewer whose snapshot raced this mutation
                // triggers an immediate 0ms refresh after attaching.
                prefsStateVersion++;
                unchangedPrefsStreak = 0;
                lastBroadcastPrefsSignature = null;
                return false;
            }
            boolean enqueued = enqueueBroadcastLocked(signature, payloadJson);
            if (!enqueued) return false;
            unchangedPrefsStreak = 0;
            if (!suspended && (scheduleNextPoll || (!hasScheduledPoll && !prefsPollRunning))) {
                schedulePollLocked(30_000L);
            }
            return true;
        }
    }

    void abortMutation(MutationToken token) {
        Objects.requireNonNull(token, "token");
        synchronized (lock) {
            if (closed) return;
            if (token.opVersion == latestMutationVersion) {
                mutationInFlight = false;
            }
            if (token.opVersion == prefsStateVersion && !suspended && hasViewers.getAsBoolean()
                    && !prefsPollRunning && !hasScheduledPoll) {
                schedulePollLocked(30_000L);
            }
        }
    }

    InitToken beginConnect() {
        synchronized (lock) {
            return new InitToken(prefsStateVersion, publishSeq);
        }
    }

    JoinResult onViewerJoined(InitToken token, String initSignature, Runnable attachViewer) {
        Objects.requireNonNull(token, "token");
        synchronized (lock) {
            if (closed) {
                return new JoinResult(false);
            }
            if (attachViewer != null) {
                attachViewer.run();
            }
            boolean publishedSinceBegin = publishSeq > token.beforePublishSeq;
            boolean versionChangedSinceBegin = prefsStateVersion != token.beforeStateVersion;
            boolean discrepancy = versionChangedSinceBegin
                    || prefsRefreshPending
                    || (prefsPollRunning && lastBroadcastPrefsSignature == null)
                    || mutationInFlight
                    || (publishedSinceBegin && (lastBroadcastPrefsSignature == null
                            || !lastBroadcastPrefsSignature.equals(initSignature)))
                    || (lastBroadcastPrefsSignature != null
                            && (initSignature == null || !lastBroadcastPrefsSignature.equals(initSignature)));
            if (discrepancy) {
                prefsStateVersion++;
                unchangedPrefsStreak = 0;
                lastBroadcastPrefsSignature = null;
                if (suspended) {
                    return new JoinResult(false);
                }
                if (prefsPollRunning) {
                    prefsRefreshPending = true;
                } else {
                    schedulePollLocked(0L);
                }
                return new JoinResult(true);
            }
            if (!suspended && !hasScheduledPoll && !prefsPollRunning) {
                schedulePollLocked(30_000L);
            }
            return new JoinResult(false);
        }
    }

    JoinResult onViewerJoined(InitToken token, String initSignature) {
        return onViewerJoined(token, initSignature, null);
    }

    void close() {
        synchronized (lock) {
            closed = true;
            cancelPollLocked();
            prefsRefreshPending = false;
            mutationInFlight = false;
        }
    }

    String lastBroadcastPrefsSignature() {
        synchronized (lock) {
            return lastBroadcastPrefsSignature;
        }
    }

    long stateVersion() {
        synchronized (lock) {
            return prefsStateVersion;
        }
    }

    long publishSeq() {
        synchronized (lock) {
            return publishSeq;
        }
    }

    long pollGeneration() {
        synchronized (lock) {
            return prefsPollGeneration;
        }
    }

    boolean isRefreshPending() {
        synchronized (lock) {
            return prefsRefreshPending;
        }
    }

    boolean isPollRunning() {
        synchronized (lock) {
            return prefsPollRunning;
        }
    }

    private boolean enqueueBroadcastLocked(String signature, String payloadJson) {
        if (closed) return false;
        final Runnable task = broadcastTaskFactory.apply(payloadJson);
        if (task == null) return false;
        try {
            outbound.execute(task);
        } catch (RejectedExecutionException ignored) {
            return false;
        }
        lastBroadcastPrefsSignature = signature;
        publishSeq++;
        return true;
    }

    private void schedulePollLocked(long delayMs) {
        if (closed) return;
        long clampedDelay = Math.max(0L, delayMs);
        long gen = ++prefsPollGeneration;
        hasScheduledPoll = scheduler.schedule(gen, clampedDelay);
        zeroDelayPollPending = hasScheduledPoll && clampedDelay == 0L;
    }

    private void cancelPollLocked() {
        prefsPollGeneration++;
        hasScheduledPoll = false;
        zeroDelayPollPending = false;
        scheduler.cancel();
    }
}
