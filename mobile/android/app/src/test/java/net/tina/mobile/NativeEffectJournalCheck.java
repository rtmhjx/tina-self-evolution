package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

/** Exercises the production journal without an Android process or HTTP. */
public final class NativeEffectJournalCheck {
    private static final class Memory implements NativeEffectJournal.Storage {
        String data = "[]";
        public String read() { return data; }
        public void save(String next) { data = next; }
    }

    private static JSONObject result(String state, String key, String value) throws Exception {
        return new JSONObject().put("ok", true).put("state", state).put(key, value);
    }

    private static NativeEffectJournal.Playback speech(NativeEffectJournal journal, String scope, String op) throws Exception {
        return journal.observe(scope, op, "/native/tts", new JSONObject().put("text", "private fixture"));
    }

    @Test public void callbackBeforeReceiptAndDuplicateAreHandledOnce() throws Exception {
        Memory store = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(store);
        NativeEffectJournal.Playback watcher = speech(journal, "one", "op");
        watcher.finished("u-1", "succeeded");
        watcher.finished("u-1", "playback_error");
        assertEquals("[]", store.data);
        watcher.accepted(result("queued", "utterance_id", "u-1"));
        watcher.finished("u-1", "stopped");
        assertFalse(store.data.contains("private fixture"));
        assertEquals(1, new JSONArray(store.data).length());
        List<JSONObject> posted = new ArrayList<>();
        journal.drain("one", "phone", envelope -> { posted.add(envelope); return envelope; });
        journal.drain("one", "phone", envelope -> { fail("resubmitted after ack"); return null; });
        assertEquals(1, posted.size());
        assertEquals("op", posted.get(0).getString("operation_id"));
        assertEquals("phone", posted.get(0).getString("device_id"));
        JSONObject effect = posted.get(0).getJSONObject("effect");
        assertEquals("succeeded", effect.getString("state"));
        assertEquals("u-1", effect.getString("utterance_id"));
        assertEquals(2, effect.length());
        assertEquals("[]", store.data);
    }

    @Test public void restartKeepsOnlyMatchingConnectionAndPlayback() throws Exception {
        Memory store = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(store);
        NativeEffectJournal.Playback watcher = journal.observe("one", "media", "/native/audio",
                new JSONObject().put("action", "play_media").put("local_file", "private fixture"));
        watcher.accepted(result("speaking", "playback_id", "p"));
        watcher.finished("p", "playback_error");
        assertFalse(store.data.contains("private fixture"));
        NativeEffectJournal restored = new NativeEffectJournal(store);
        restored.drain("two", "phone", envelope -> { fail("wrong host"); return null; });
        restored.drain("one", "phone", envelope -> envelope.put("device_id", "other"));
        restored.drain("one", "phone", envelope -> envelope.put("operation_id", "other"));
        restored.drain("one", "phone", envelope -> {
            envelope.getJSONObject("effect").put("playback_id", "mismatch"); return envelope;
        });
        assertEquals(1, new JSONArray(store.data).length());
        restored.drain("one", "phone", envelope -> {
            JSONObject effect = envelope.getJSONObject("effect");
            assertEquals("p", effect.getString("playback_id"));
            assertEquals("playback_error", effect.getString("state"));
            return envelope;
        });
        assertEquals("[]", store.data);
    }

    @Test public void oldHostsNonPlaybackAndContradictoryReceiptsStaySilent() throws Exception {
        Memory store = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(store);
        assertNull(speech(journal, "", "old-host"));
        assertNull(journal.observe("one", "capture", "/native/capture", new JSONObject()));
        assertNull(journal.observe("one", "stop", "/native/audio", new JSONObject().put("action", "stop")));
        for (JSONObject receipt : new JSONObject[] {
                result("queued", "utterance_id", "wrong"),
                result("queued", "utterance_id", "u").put("ok", false),
                result("rejected", "utterance_id", "u"),
                result("succeeded", "utterance_id", "u").put("deduplicated", true) }) {
            NativeEffectJournal.Playback observer = speech(journal, "one", "rejected");
            observer.accepted(receipt);
            observer.finished("u", "succeeded");
        }
        NativeEffectJournal.Playback invalid = speech(journal, "one", "bad-event");
        invalid.accepted(result("queued", "utterance_id", "u"));
        invalid.finished("u", "speaking");
        assertEquals("[]", store.data);
    }

    @Test public void interruptedAudioAndTransientFailureRetryWithoutStarvingNextItem() throws Exception {
        Memory store = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(store);
        for (String op : new String[]{"a","b"}) {
            NativeEffectJournal.Playback playback = journal.observe("one", op, "/native/audio",
                    new JSONObject().put("action", "tts"));
            playback.accepted(result("queued", "utterance_id", op));
            playback.finished(op, "stopped");
        }
        try {
            journal.drain("one", "phone", envelope -> { throw new IOException("offline"); });
            fail("expected network error");
        } catch (IOException expected) {
            assertEquals("offline", expected.getMessage());
        }
        NativeEffectJournal restored = new NativeEffectJournal(store);
        List<String> ids = new ArrayList<>();
        restored.drain("one", "phone", envelope -> {
            assertEquals("stopped", envelope.getJSONObject("effect").getString("state"));
            ids.add(envelope.getString("operation_id"));
            return envelope;
        });
        assertArrayEquals(new String[]{"b", "a"}, ids.toArray(new String[0]));
        assertEquals("[]", store.data);
    }

    @Test public void missingVendorCallbacksAndShutdownDoNotInventPlaybackOutcomes() throws Exception {
        Memory store = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(store);
        NativeEffectJournal.Callbacks callbacks = new NativeEffectJournal.Callbacks();
        for (int i = 0; i <= NativeEffectJournal.LIMIT; i++) {
            String id = "u-" + i;
            NativeEffectJournal.Playback watcher = speech(journal, "one", "op-" + i);
            watcher.accepted(result("queued", "utterance_id", id));
            callbacks.watch(id, watcher);
        }
        callbacks.finish("u-0", "succeeded"); // Too late. Its association was evicted.
        callbacks.forget("u-1");
        callbacks.finish("u-1", "stopped");
        callbacks.finish(null, "playback_error");
        assertEquals("[]", store.data);
        callbacks.finish("u-2", "succeeded");
        callbacks.finish("u-2", "stopped");
        callbacks.clear();
        callbacks.finish("u-3", "playback_error");
        JSONArray saved = new JSONArray(store.data);
        assertEquals(1, saved.length());
        assertEquals("op-2", saved.getJSONObject(0).getString("operation_id"));
        assertEquals("succeeded", saved.getJSONObject(0).getString("state"));
    }

    @Test public void malformedStorageIsRecoverableAndRetriesStayBounded() throws Exception {
        Memory store = new Memory();
        store.data = "invalid";
        NativeEffectJournal journal = new NativeEffectJournal(store);
        for (int i = 0; i <= NativeEffectJournal.LIMIT; i++) {
            NativeEffectJournal.Playback watcher = speech(journal, "one", "id-" + i);
            watcher.accepted(result("queued", "utterance_id", "u"));
            watcher.finished("u", "succeeded");
        }
        assertEquals(NativeEffectJournal.LIMIT, new JSONArray(store.data).length());
        AtomicInteger sent = new AtomicInteger();
        journal.drain("one", "phone", envelope -> {
            assertNotEquals("id-0", envelope.getString("operation_id"));
            sent.incrementAndGet();
            return envelope;
        });
        assertEquals(4, sent.get());
        assertEquals(NativeEffectJournal.LIMIT - 4, new JSONArray(store.data).length());
    }
}
