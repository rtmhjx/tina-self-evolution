package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;

/**
 * A phone can finish speaking before the first HTTP receipt comes back. Pair
 * the two facts locally and retry only the small effect, never the playback.
 * Entries contain operation/playback identifiers and a connection fingerprint.
 * There is no speech, file, endpoint, credential or permission in the journal.
 */
final class NativeEffectJournal {
    interface Storage {
        String read();
        void save(String json);
    }

    interface Sender {
        JSONObject post(JSONObject envelope) throws Exception;
    }

    static final int LIMIT = 256;
    private final Storage storage;
    private final ArrayDeque<Entry> queue = new ArrayDeque<>();

    NativeEffectJournal(Storage storage) {
        this.storage = storage;
        try {
            JSONArray stored = new JSONArray(storage.read());
            for (int i = Math.max(0, stored.length() - LIMIT); i < stored.length(); i++) {
                JSONObject item = stored.optJSONObject(i);
                if (item == null) continue;
                Entry entry = new Entry(item.optString("scope"), item.optString("operation_id"),
                        item.optString("key"), item.optString("playback"), item.optString("state"));
                if (entry.valid()) queue.addLast(entry);
            }
        } catch (Exception ignored) {
            // A damaged queue never authorizes a replay or a successful result.
        }
    }

    Playback observe(String scope, String operationId, String path, JSONObject args) {
        if (scope.isEmpty() || operationId.isEmpty()) return null;
        String action = args.optString("action");
        if ("/native/tts".equals(path) || ("/native/audio".equals(path) && "tts".equals(action))) {
            return new Playback(scope, operationId, "utterance_id");
        }
        if ("/native/audio".equals(path) && "play_media".equals(action)) {
            return new Playback(scope, operationId, "playback_id");
        }
        return null;
    }

    /**
     * A vendor TTS engine can omit its last callback. Keep only a bounded
     * set of in-flight associations, independent of the offline delivery queue.
     * Forgetting an ID leaves its receipt pending, never evidence of a stop.
     */
    static final class Callbacks {
        private final LinkedHashMap<String, Playback> active = new LinkedHashMap<>();

        synchronized void watch(String id, Playback observer) {
            if (observer == null) return;
            active.put(id, observer);
            if (active.size() > LIMIT) active.remove(active.keySet().iterator().next());
        }

        synchronized void forget(String id) { active.remove(id); }
        synchronized void clear() { active.clear(); }

        void finish(String id, String state) {
            // First callback wins. Do not hold the map lock during persistence.
            Playback observer;
            synchronized (this) { observer = active.remove(id); }
            if (observer != null) observer.finished(id, state);
        }
    }

    final class Playback {
        private final String scope;
        private final String operationId;
        private final String key;
        private String accepted;
        private String finished;
        private String state;
        private boolean settled;

        private Playback(String scope, String operationId, String key) {
            this.scope = scope;
            this.operationId = operationId;
            this.key = key;
        }

        synchronized void accepted(JSONObject receipt) {
            if (settled || accepted != null) return;
            String phase = receipt.optString("state");
            if (!receipt.optBoolean("ok") || !("queued".equals(phase) || "speaking".equals(phase))) {
                settled = true;
                return;
            }
            accepted = receipt.optString(key);
            pair();
        }

        synchronized void finished(String id, String outcome) {
            if (settled || finished != null) return;
            finished = id;
            state = outcome;
            pair();
        }

        private void pair() {
            if (accepted == null || finished == null) return;
            settled = true;
            if (accepted.equals(finished)) append(new Entry(scope, operationId, key, accepted, state));
        }
    }

    private static final class Entry {
        final String scope, operationId, key, playback, state;

        Entry(String scope, String operationId, String key, String playback, String state) {
            this.scope = scope;
            this.operationId = operationId;
            this.key = key;
            this.playback = playback;
            this.state = state;
        }

        boolean valid() {
            return !scope.isEmpty() && !operationId.isEmpty() && !playback.isEmpty()
                    && ("utterance_id".equals(key) || "playback_id".equals(key))
                    && ("succeeded".equals(state) || "stopped".equals(state) || "playback_error".equals(state));
        }

        JSONObject envelope(String device) throws Exception {
            JSONObject effect = new JSONObject().put("state", state).put(key, playback);
            return new JSONObject().put("device_id", device).put("operation_id", operationId).put("effect", effect);
        }

        boolean matches(String device, JSONObject ack) {
            if (ack == null || !device.equals(ack.optString("device_id")) || !operationId.equals(ack.optString("operation_id"))) {
                return false;
            }
            JSONObject effect = ack.optJSONObject("effect");
            return effect != null && state.equals(effect.optString("state")) && playback.equals(effect.optString(key));
        }
    }

    private synchronized void append(Entry entry) {
        if (!entry.valid()) return;
        for (Entry item : queue) {
            if (entry.scope.equals(item.scope) && entry.operationId.equals(item.operationId)) return;
        }
        if (queue.size() == LIMIT) queue.removeFirst();
        queue.addLast(entry);
        save();
    }

    private void save() {
        try {
            JSONArray items = new JSONArray();
            for (Entry item : queue) {
                items.put(new JSONObject().put("scope", item.scope).put("operation_id", item.operationId)
                        .put("key", item.key).put("playback", item.playback).put("state", item.state));
            }
            storage.save(items.toString());
        } catch (Exception ignored) {
            // Keep in-memory observations retryable even if local persistence fails.
        }
    }

    void drain(String scope, String device, Sender sender) throws Exception {
        List<Entry> batch = new ArrayList<>();
        synchronized (this) {
            for (Entry item : queue) {
                if (scope.equals(item.scope)) batch.add(item);
                if (batch.size() == 4) break;
            }
        }
        // The existing sync worker owns HTTP. It never holds a callback lock
        // across the network, and a stale receipt cannot starve later entries.
        for (Entry item : batch) {
            boolean delivered = false;
            try {
                delivered = item.matches(device, sender.post(item.envelope(device)));
            } finally {
                synchronized (this) {
                    if (queue.remove(item)) {
                        if (!delivered) queue.addLast(item);
                        save();
                    }
                }
            }
        }
    }
}
