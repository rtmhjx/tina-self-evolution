package net.tina.mobile;

import org.json.JSONObject;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** A read-only timeline. Original records, cursors and delivery state remain in their stores. */
final class TimelineProjection {
    static final class Item {
        final String key, source, kind, time, text, state;
        final JSONObject original;
        Item(String key, String source, String kind, String time, String text, String state, JSONObject original) {
            this.key = key; this.source = source; this.kind = kind; this.time = time; this.text = text; this.state = state; this.original = original;
        }
        long epoch() { try { return Instant.parse(time).toEpochMilli(); } catch (Exception ignored) { return Long.MIN_VALUE; } }
    }
    private static String key(String device, String id) { return device + "\u0000" + id; }
    static List<Item> merge(List<JSONObject> coo, List<JSONObject> feed, List<LocalStore.Entry> messages,
                            List<JSONObject> touches, String deviceId, String serverId) {
        ArrayList<Item> result = new ArrayList<>();
        Set<String> represented = new HashSet<>();
        Map<String, LocalStore.Entry> local = new HashMap<>();
        for (LocalStore.Entry entry : messages) local.put(key(deviceId, entry.id), entry);
        for (JSONObject event : coo) {
            JSONObject meta = event.optJSONObject("meta");
            String device = meta == null ? "" : meta.optString("device_id"), id = meta == null ? "" : meta.optString("message_id");
            String type = event.optString("type"), source = event.optString("source", "Coo");
            String identity = key(device, id);
            // Only the channel's own message/touch ID denotes the same original as a phone row.
            boolean same = CooMobileSource.matches(source) && ("coo_mobile.message".equals(type) || "coo_mobile.pet_touch".equals(type)) && !device.isEmpty() && !id.isEmpty();
            if (same) represented.add(identity);
            LocalStore.Entry own = same ? local.get(identity) : null;
            long cursor = event.optLong("cursor", 0);
            String baseStatus = own == null ? "已记录" : state(own.state);
            if ("archive-only".equals(event.optString("contextDelivery"))) baseStatus = "已归档";
            String status = (cursor > 0 ? ("#" + cursor + " · ") : "") + baseStatus;
            String rawConsoleText = event.optString("text");
            if (rawConsoleText.isEmpty() && own != null) rawConsoleText = own.text;
            result.add(new Item("coo:" + serverId + ":" + cursor, source, type, event.optString("ts"),
                    rawConsoleText, status, event));
        }
        for (JSONObject event : feed) {
            String kind = event.optString("kind"), device = event.optString("device_id"), id = event.optString("id");
            if ("message_state".equals(kind)) continue;
            String identity = key(device, id);
            if (("user_message".equals(kind) || "pet_touch".equals(kind)) && represented.contains(identity)) continue;
            if ("user_message".equals(kind) || "assistant_message".equals(kind) || "pet_touch".equals(kind)) represented.add(identity);
            String text = event.optString("text"); if (text.isEmpty()) continue;
            String labelKind = "assistant_message".equals(kind) ? "coo_mobile.reply" : kind;
            result.add(new Item("feed:" + serverId + ":" + event.optLong("seq"), "coo_mobile", labelKind, event.optString("created_at"), text,
                    "seq #" + event.optLong("seq") + " · " + ("user_message".equals(kind) ? state(event.optString("state")) : "已送达"), event));
        }
        for (LocalStore.Entry entry : messages) {
            String identity = key(deviceId, entry.id); if (represented.contains(identity)) continue;
            JSONObject original = new JSONObject();
            try { original.put("id", entry.id).put("device_id", deviceId).put("role", entry.role).put("text", entry.text)
                    .put("created_at", entry.createdAt).put("state", entry.state).put("source_ref", entry.source == null ? JSONObject.NULL : entry.source); }
            catch (Exception ignored) { }
            result.add(new Item("phone:" + identity, "本机", entry.role, entry.createdAt, entry.text, state(entry.state), original));
        }
        for (JSONObject event : touches) {
            String identity = key(deviceId, event.optString("id")); if (represented.contains(identity)) continue;
            result.add(new Item("touch:" + identity, "本机桌宠", "互动", event.optString("created_at"), event.optString("kind"),
                    "queued".equals(event.optString("state")) ? "本机待同步" : "服务端已接收", event));
        }
        result.sort(Comparator.comparingLong(Item::epoch).reversed().thenComparing(item -> item.key));
        return result;
    }
    static String state(String value) {
        switch (value) {
            case "queued": return "本机待同步";
            case "accepted": return "服务端已接收";
            case "delivered": return "已送达对话";
            case "discarded": return "已归档";
            case "conflict": return "原文冲突 · 待处理";
            case "rejected": return "当前 World 不支持此格式";
            case "interrupted": return "本次已中断 · 后续可继续";
            case "media_denied": return "此会话不支持附件 · 原文件已保留";
            case "delivery_unknown": return "送达状态未知 · 原文已保留";
            default: return "已同步";
        }
    }
}
