package net.tina.mobile;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class SyncClientEventHeadTest {
    @Test public void onlyAnExactSafeCursorSuppressesTheEventRead() {
        long max = 9_007_199_254_740_991L;
        for (long cursor : new long[]{0, Integer.MAX_VALUE, 1L << 32, max}) {
            String head = Long.toString(cursor);
            assertTrue(SyncClient.matchesEventHead(head, cursor));
            assertFalse(SyncClient.matchesEventHead(head, cursor + 1));
            assertFalse(SyncClient.matchesEventHead(head, cursor - 1));
        }
        assertFalse(SyncClient.matchesEventHead("-1", -1));
        assertFalse(SyncClient.matchesEventHead(Long.toString(max + 1), max + 1));
    }

    @Test public void malformedHintsNeverSuppressAnEventRead() {
        for (Object head : new Object[]{null, JSONObject.NULL, 1, 1L, 1.0, true, "", "01", "+1", "1.0", "1e0", "1 ", " 1"}) {
            assertFalse(SyncClient.matchesEventHead(head, 1));
        }
    }
}
