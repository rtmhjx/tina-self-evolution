package net.tina.mobile;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** JUnit tests for SyncPollSchedule 8-arg regression, 9-arg screen-off BT keepalive, and wake-lock policy. */
public final class SyncPollScheduleUnitTest {

    @Test
    public void legacyEightArgScreenOffIntervalsUnchanged() {
        assertEquals(90_000L, SyncPollSchedule.computePollIntervalMs(false, true, false, false, true, true, 0L, true));
        assertEquals(60_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, false, true, true, 0L, true));
        assertEquals(45_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, true, false, false, 0L, false));
        assertEquals(45_000L, SyncPollSchedule.computePollIntervalMs(false, false, false, false, true, true, 0L, false));
    }

    @Test
    public void screenOffBluetoothAudioActiveUsesResponsiveTiers() {
        // Active (< 60s idle or pending outbox)
        assertEquals(10_000L, SyncPollSchedule.computePollIntervalMs(false, true, false, false, false, false, 0L, false, true));
        assertEquals(4_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, false, false, false, 30_000L, false, true));
        assertEquals(3_000L, SyncPollSchedule.computePollIntervalMs(false, false, false, false, false, false, 30_000L, false, true));
        assertEquals(3_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, true, false, false, 500_000L, true, true));

        // Warm (60s <= idle < 300s)
        assertEquals(20_000L, SyncPollSchedule.computePollIntervalMs(false, true, false, false, false, false, 60_000L, false, true));
        assertEquals(8_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, false, false, false, 120_000L, false, true));
        assertEquals(5_000L, SyncPollSchedule.computePollIntervalMs(false, false, false, false, false, false, 299_999L, false, true));

        // Deep idle (>= 300s)
        assertEquals(45_000L, SyncPollSchedule.computePollIntervalMs(false, true, false, false, false, false, 300_000L, false, true));
        assertEquals(15_000L, SyncPollSchedule.computePollIntervalMs(false, false, true, false, false, false, 600_000L, false, true));
        assertEquals(10_000L, SyncPollSchedule.computePollIntervalMs(false, false, false, false, false, false, 600_000L, false, true));
    }

    @Test
    public void screenOffWakeLockRespects30MinuteCap() {
        assertTrue(SyncPollSchedule.shouldHoldScreenOffWakeLock(false, true, 0L));
        assertTrue(SyncPollSchedule.shouldHoldScreenOffWakeLock(false, true, 1_799_999L));
        assertFalse(SyncPollSchedule.shouldHoldScreenOffWakeLock(false, true, 1_800_000L));
        assertFalse(SyncPollSchedule.shouldHoldScreenOffWakeLock(true, true, 0L));
        assertFalse(SyncPollSchedule.shouldHoldScreenOffWakeLock(false, false, 0L));
    }

    @Test public void periodicPollJoinsCurrentRequest() {
        SyncPollSchedule.NativeDispatch polls = new SyncPollSchedule.NativeDispatch();
        assertTrue(polls.begin(false));
        assertFalse(polls.begin(false));
        assertFalse(polls.finish(true));
        assertTrue(polls.begin(false));
    }

    @Test public void latestChangeWhileBusyFollowsImmediatelyAndOnlyOnce() {
        SyncPollSchedule.NativeDispatch polls = new SyncPollSchedule.NativeDispatch();
        assertTrue(polls.begin(false));
        for (int i = 0; i < 100; i++) assertFalse(polls.begin(true));
        assertFalse(polls.begin(false));
        assertTrue(polls.finish(true));
        assertFalse(polls.finish(true));
        assertTrue(polls.begin(true));
        assertFalse(polls.finish(true));
    }

    @Test public void stopDiscardsQueuedSnapshot() {
        SyncPollSchedule.NativeDispatch polls = new SyncPollSchedule.NativeDispatch();
        assertTrue(polls.begin(true));
        assertFalse(polls.begin(true));
        assertFalse(polls.finish(false));
        assertTrue(polls.begin(true));
        assertFalse(polls.finish(true));
    }
}
