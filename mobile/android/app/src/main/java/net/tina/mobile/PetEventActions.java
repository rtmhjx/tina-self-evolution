package net.tina.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;

/** Recognizes and parses Cortico desktop-pet, coo_mobile.pet_control, pet.command, and reply cues. */
final class PetEventActions {
    private PetEventActions() {}

    static boolean explicitInterrupt(String source, String kind, String word) {
        return "desktop-pet".equals(source) && "say".equals(kind) && "interrupt-animation".equals(word);
    }

    static boolean mobileInterrupt(String source, String type, String action, String target, String device) {
        return CooMobileSource.matches(source) && "coo_mobile.pet_control".equals(type) &&
                "interrupt".equals(action) && device != null && !device.isEmpty() && device.equals(target);
    }

    static List<String> parseActions(JSONArray array) {
        if (array == null || array.length() == 0) return Collections.emptyList();
        ArrayList<String> raw = new ArrayList<>(Math.min(array.length(), AvatarCommandDispatcher.MAX_ACTIONS));
        for (int i = 0; i < array.length(); i++) {
            Object item = array.opt(i);
            if (item instanceof String) raw.add((String) item);
        }
        return AvatarCommandDispatcher.sanitizeActions(raw);
    }

    static List<String> parseActionsJsonString(String rawJson) {
        if (rawJson == null || rawJson.trim().isEmpty()) return Collections.emptyList();
        try {
            return parseActions(new JSONArray(rawJson));
        } catch (Exception ignored) {
            return Collections.emptyList();
        }
    }

    static AvatarCommandDispatcher.AvatarCue parseAvatarCue(JSONObject raw) {
        if (raw == null) return null;
        String expression = raw.opt("expression") instanceof String ? raw.optString("expression") : null;
        String motion = raw.opt("motion") instanceof String ? raw.optString("motion") : null;
        String pose = raw.opt("pose") instanceof String ? raw.optString("pose") : null;

        LinkedHashMap<String, Double> blendshapes = new LinkedHashMap<>();
        JSONObject shapesObj = raw.optJSONObject("blendshapes");
        if (shapesObj != null) {
            Iterator<String> keys = shapesObj.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object val = shapesObj.opt(key);
                if (val instanceof Number) blendshapes.put(key, ((Number) val).doubleValue());
            }
        }

        String lookAtTarget = null;
        double[] lookAtCoords = null;
        Object lookAt = raw.opt("look_at");
        if (lookAt instanceof String) {
            lookAtTarget = (String) lookAt;
        } else if (lookAt instanceof JSONObject) {
            JSONObject obj = (JSONObject) lookAt;
            Object xVal = obj.opt("x");
            Object yVal = obj.opt("y");
            Object zVal = obj.opt("z");
            if (xVal instanceof Number && yVal instanceof Number) {
                double x = ((Number) xVal).doubleValue();
                double y = ((Number) yVal).doubleValue();
                if (zVal instanceof Number) {
                    lookAtCoords = new double[]{x, y, ((Number) zVal).doubleValue()};
                } else if (zVal == null || zVal == JSONObject.NULL) {
                    lookAtCoords = new double[]{x, y};
                }
            }
        }

        int durationMs = raw.opt("duration_ms") instanceof Number ? raw.optInt("duration_ms", 0) : 0;
        AvatarCommandDispatcher.AvatarCue cue = new AvatarCommandDispatcher.AvatarCue(
                expression, motion, pose, blendshapes, lookAtTarget, lookAtCoords, durationMs);
        return cue.isEmpty() ? null : cue;
    }

    static AvatarCommandDispatcher.AvatarCue parseAvatarCueJsonString(String rawJson) {
        if (rawJson == null || rawJson.trim().isEmpty()) return null;
        try {
            return parseAvatarCue(new JSONObject(rawJson));
        } catch (Exception ignored) {
            return null;
        }
    }

    static JSONObject toCueJson(AvatarCommandDispatcher.AvatarCue cue) {
        if (cue == null || cue.isEmpty()) return null;
        JSONObject out = new JSONObject();
        try {
            if (cue.expression != null) out.put("expression", cue.expression);
            if (cue.motion != null) out.put("motion", cue.motion);
            if (cue.pose != null) out.put("pose", cue.pose);
            if (!cue.blendshapes.isEmpty()) out.put("blendshapes", new JSONObject(cue.blendshapes));
            if (cue.lookAtTarget != null) {
                out.put("look_at", cue.lookAtTarget);
            } else if (cue.lookAtCoords != null) {
                JSONObject coords = new JSONObject().put("x", cue.lookAtCoords[0]).put("y", cue.lookAtCoords[1]);
                if (cue.lookAtCoords.length == 3) coords.put("z", cue.lookAtCoords[2]);
                out.put("look_at", coords);
            }
            if (cue.durationMs > 0) out.put("duration_ms", cue.durationMs);
        } catch (Exception ignored) {
            return null;
        }
        return out.length() == 0 ? null : out;
    }

    static AvatarCommandDispatcher.AvatarCommand fromPetCommand(JSONObject event, String deviceId) {
        if (event == null || !"pet.command".equals(event.optString("type"))) return null;
        JSONObject command = event.optJSONObject("command");
        if (command == null) return null;
        String t = command.optString("t");
        if (!"interrupt".equals(t) && !"act".equals(t)) return null;
        String id = command.optString("id", "");
        if (id.isEmpty() && event.optLong("cursor", 0) > 0) id = "pet-command-" + event.optLong("cursor");

        String targetDevice = command.optString("device_id", "");
        if (!targetDevice.isEmpty() && !targetDevice.equals(deviceId)) return null;
        if ((id.startsWith("pet-control-") || "interrupt".equals(t))
                && (deviceId == null || deviceId.isEmpty() || !deviceId.equals(targetDevice))) {
            return null;
        }

        if ("interrupt".equals(t)) return AvatarCommandDispatcher.AvatarCommand.interrupt(id);
        return parseActCommand(id, command);
    }

    static AvatarCommandDispatcher.AvatarCommand fromMobilePetControl(JSONObject event, String deviceId) {
        if (event == null || !CooMobileSource.matches(event.optString("source"))
                || !"coo_mobile.pet_control".equals(event.optString("type"))) return null;
        JSONObject meta = event.optJSONObject("meta");
        if (meta == null) return null;
        String target = meta.optString("device_id", "");
        if (deviceId == null || deviceId.isEmpty() || !deviceId.equals(target)) return null;
        long cursor = event.optLong("cursor", 0);
        String id = cursor > 0 ? "pet-control-" + cursor : null;
        String action = meta.optString("action", "");
        if ("interrupt".equals(action)) return AvatarCommandDispatcher.AvatarCommand.interrupt(id);
        if ("act".equals(action)) return parseActCommand(id, meta);
        return null;
    }

    static AvatarCommandDispatcher.AvatarCommand fromPetStateAct(JSONObject event, String deviceId) {
        if (event == null || !CooMobileSource.matches(event.optString("source"))
                || !"coo_mobile.pet_state".equals(event.optString("type"))) return null;
        JSONObject meta = event.optJSONObject("meta");
        JSONObject command = meta == null ? null : meta.optJSONObject("command");
        if (command == null || !"act".equals(command.optString("t"))) return null;
        String target = command.optString("device_id", "");
        if (!target.isEmpty() && !target.equals(deviceId)) return null;
        String id = command.optString("id", "");
        if (id.isEmpty() && event.optLong("cursor", 0) > 0) id = "pet-state-" + event.optLong("cursor");
        return parseActCommand(id, command);
    }

    static AvatarCommandDispatcher.AvatarCommand fromReply(LocalStore.Entry entry) {
        if (entry == null) return null;
        List<String> actions = parseActionsJsonString(entry.petActions);
        AvatarCommandDispatcher.AvatarCue cue = parseAvatarCueJsonString(entry.avatarCue);
        return AvatarCommandDispatcher.AvatarCommand.say("mobile-reply-" + entry.id, entry.text, actions, cue);
    }

    private static AvatarCommandDispatcher.AvatarCommand parseActCommand(String id, JSONObject payload) {
        List<String> actions = parseActions(payload.optJSONArray("actions"));
        if (actions.isEmpty()) {
            String legacyWord = AvatarCommandDispatcher.sanitizeActionToken(payload.optString("word", ""));
            if (legacyWord == null) {
                String legacyAction = payload.optString("action", "");
                if (!"act".equals(legacyAction) && !"interrupt".equals(legacyAction)) {
                    legacyWord = AvatarCommandDispatcher.sanitizeActionToken(legacyAction);
                }
            }
            if (legacyWord != null) actions = Collections.singletonList(legacyWord);
        }
        int holdMs = payload.opt("hold_ms") instanceof Number ? payload.optInt("hold_ms", 0) : 0;
        boolean interrupt = payload.optBoolean("interrupt", false);
        AvatarCommandDispatcher.AvatarCue cue = parseAvatarCue(payload.optJSONObject("avatar_cue"));
        if (actions.isEmpty() && !interrupt && cue == null) return null;
        return AvatarCommandDispatcher.AvatarCommand.act(id, actions, holdMs, interrupt, cue);
    }
}
