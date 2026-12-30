package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

/** A deterministic peer for the optional Node/JVM wire check, without Android APIs. */
public final class NativeEffectJournalWire {
    private NativeEffectJournalWire() { }

    private static final class Memory implements NativeEffectJournal.Storage {
        String value = "[]";
        public String read() { return value; }
        public void save(String json) { value = json; }
    }

    public static void main(String[] args) throws Exception {
        Memory memory = new Memory();
        NativeEffectJournal journal = new NativeEffectJournal(memory);
        String[] states = { "succeeded", "playback_error", "stopped" };
        JSONArray items = new JSONArray();
        for (int i = 0; i < states.length; i++) {
            String operation = "fixture-" + i;
            String path = i == 0 ? "/native/tts" : "/native/audio";
            String key = i == 1 ? "playback_id" : "utterance_id";
            JSONObject input = new JSONObject().put("action", i == 1 ? "play_media" : "tts");
            if (i == 0) input = new JSONObject().put("text", "synthetic");
            JSONObject receipt = new JSONObject().put("state", i == 1 ? "speaking" : "queued")
                    .put("ok", true).put(key, "p-" + i);
            NativeEffectJournal.Playback observer = journal.observe("fixture-scope", operation, path, input);
            observer.accepted(receipt);
            observer.finished("p-" + i, states[i]);
            items.put(new JSONObject().put("operation_id", operation).put("path", path)
                    .put("args", input).put("result", receipt));
        }
        JSONArray replies = args.length == 0 ? null : new JSONArray(args[0]);
        int[] index = { 0 };
        new NativeEffectJournal(memory).drain("fixture-scope", "phone", envelope -> {
            int n = index[0]++;
            items.getJSONObject(n).put("envelope", envelope);
            return replies == null ? null : replies.getJSONObject(n);
        });
        if (index[0] != states.length) throw new AssertionError("missing device callback");
        if (replies != null && !"[]".equals(memory.value)) throw new AssertionError("unacknowledged effect");
        System.out.println(items);
    }
}
