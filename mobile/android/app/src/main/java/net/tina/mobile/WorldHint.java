package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.Locale;

/** A display projection of an existing event, not a new model utterance or new fact. */
final class WorldHint {
    final String source, text;
    final long cursor;
    final boolean petSay;
    private WorldHint(String source, String text, long cursor, boolean petSay) {
        this.source = source; this.text = petSay ? text : shorten(text, 100); this.cursor = cursor; this.petSay = petSay;
    }

    // A hint is only a compact projection; the complete original is kept in the event timeline.
    private static String shorten(String value, int limit) {
        String compact = value == null ? "" : value.replaceAll("\\s+", " ").trim();
        int count = compact.codePointCount(0, compact.length());
        return count <= limit ? compact : compact.substring(0, compact.offsetByCodePoints(0, limit - 1)) + "…";
    }

    private static String starpostDigest(String text) {
        String prefix = "[星邮更新汇总]";
        if (!text.startsWith(prefix)) return null;
        try {
            int start = text.indexOf('{', prefix.length());
            int end = text.indexOf('\n', start);
            if (end < 0) end = text.length();
            JSONObject digest = new JSONObject(text.substring(start, end).trim());
            int count = Math.max(0, digest.optInt("events", 0));
            String result = count > 0 ? "星邮有 " + count + " 条更新" : "星邮有新更新";
            JSONArray items = digest.optJSONArray("items");
            JSONObject latest = items == null ? null : items.optJSONObject(0);
            if (latest != null) {
                String preview = shorten(latest.optString("preview", ""), 45);
                String author = shorten(latest.optString("nickname", latest.optString("author", "")), 15);
                if (!preview.isEmpty()) result += "：" + (author.isEmpty() ? "" : author + "：") + preview;
            }
            return result + "。详情见事件时间线";
        } catch (Exception ignored) {
            return "星邮有新更新，详情见事件时间线";
        }
    }
    static WorldHint from(JSONObject event) {
        return from(event, false);
    }
    static WorldHint from(JSONObject event, boolean includeOrdinaryEvents) {
        String source = event.optString("source", "").trim();
        if (source.isEmpty()) return null;
        JSONObject meta = event.optJSONObject("meta");
        String kind = meta == null ? "" : meta.optString("kind", "");
        if (source.equals("desktop-pet")) {
            if (!event.optString("type").equals("desktop-pet.self")) {
                String text = event.optString("text", "").trim();
                return includeOrdinaryEvents && !text.isEmpty() ? new WorldHint(source, text, event.optLong("cursor"), false) : null;
            }
            if (kind.equals("say")) {
                JSONArray beats = meta.optJSONArray("beats"); StringBuilder text = new StringBuilder();
                if (beats != null) for (int i = 0; i < beats.length(); i++) {
                    JSONObject beat = beats.optJSONObject(i); if (beat == null) continue;
                    String part = beat.optString("text", "").trim();
                    if (!part.isEmpty()) { if (text.length() > 0) text.append('\n'); text.append(part); }
                }
                return text.length() == 0 ? null : new WorldHint(source, text.toString(), event.optLong("cursor"), true);
            }
            if (kind.equals("ask") && !meta.optString("question").trim().isEmpty())
                return new WorldHint(source, "桌宠提问：" + meta.optString("question") + "（请在原窗口回答）", event.optLong("cursor"), false);
            String text = event.optString("text", "").trim();
            return includeOrdinaryEvents && !text.isEmpty() ? new WorldHint(source, text, event.optLong("cursor"), false) : null;
        }
        String type = event.optString("type", "").toLowerCase(Locale.ROOT);
        String flag = kind.toLowerCase(Locale.ROOT);
        Object notice = meta == null ? null : meta.opt("notification");
        boolean explicit = Boolean.TRUE.equals(notice) || notice instanceof JSONObject || notice instanceof String && !((String) notice).trim().isEmpty();
        boolean named = type.matches(".*(^|[._:/-])(notice|notification|notify|alert|alarm|reminder|remind|prompt|tip|warning|warn)([._:/-]|$).*")
                || flag.matches("notice|notification|notify|alert|alarm|reminder|remind|prompt|tip|warning|warn");
        if (!explicit && !named && (!includeOrdinaryEvents || CooMobileSource.matches(source))) return null;
        String text = event.optString("text", "").trim();
        if (notice instanceof JSONObject) text = ((JSONObject) notice).optString("text", text).trim();
        if (notice instanceof String) text = ((String) notice).trim();
        if (text.isEmpty()) return null;
        if ("starpost".equals(source)) {
            String digest = starpostDigest(text);
            if (digest != null) text = digest;
        }
        return new WorldHint(source, text, event.optLong("cursor"), false);
    }
}
