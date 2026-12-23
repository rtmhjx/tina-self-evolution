package net.tina.mobile;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure-Java command dispatcher decoupling protocol commands (`act`, `interrupt`, `say`) and
 * future 3D cues (`avatar_cue`) from the active renderer (2D Coopanion Body API 2 or future
 * glTF/VRM skeletal + BlendShape renderer).
 */
final class AvatarCommandDispatcher {
    static final int MAX_ACTIONS = 6;
    static final int MIN_DURATION_MS = 100;
    static final int MAX_DURATION_MS = 30_000;
    static final int MAX_BLENDSHAPES = 32;
    private static final int MAX_SEEN_IDS = 256;

    private static final Pattern ACTION_TOKEN_RE = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
    private static final Pattern CUE_TOKEN_RE = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$");
    private static final Set<String> LOOK_AT_TARGETS = new LinkedHashSet<>(
            Arrays.asList("user", "camera", "center", "left", "right", "up", "down", "away"));

    enum RendererKind {
        BODY_API_2,
        GLTF_VRM_3D
    }

    static final class AvatarCue {
        final String expression;
        final String motion;
        final String pose;
        final Map<String, Double> blendshapes;
        final String lookAtTarget;
        final double[] lookAtCoords;
        final int durationMs;

        AvatarCue(
                String expression,
                String motion,
                String pose,
                Map<String, Double> blendshapes,
                String lookAtTarget,
                double[] lookAtCoords,
                int durationMs) {
            this.expression = sanitizeCueToken(expression);
            this.motion = sanitizeCueToken(motion);
            this.pose = sanitizeCueToken(pose);
            this.blendshapes = sanitizeBlendshapes(blendshapes);
            this.lookAtTarget = sanitizeLookAtTarget(lookAtTarget);
            this.lookAtCoords = sanitizeLookAtCoords(lookAtCoords);
            this.durationMs = normalizeDurationMs(durationMs);
        }

        boolean isEmpty() {
            return expression == null
                    && motion == null
                    && pose == null
                    && blendshapes.isEmpty()
                    && lookAtTarget == null
                    && lookAtCoords == null
                    && durationMs <= 0;
        }

        /** Derive ordered 2D Body API 2 fallback action words when explicit `actions` is absent. */
        List<String> fallbackActions() {
            LinkedHashSet<String> out = new LinkedHashSet<>();
            addActionIfValid(out, pose);
            addActionIfValid(out, motion);
            addActionIfValid(out, expression);
            if (out.isEmpty()) return Collections.emptyList();
            return Collections.unmodifiableList(new ArrayList<>(out));
        }

        double[] copyLookAtCoords() {
            return lookAtCoords == null ? null : Arrays.copyOf(lookAtCoords, lookAtCoords.length);
        }

        private static void addActionIfValid(Set<String> target, String candidate) {
            String token = sanitizeActionToken(candidate);
            if (token != null && target.size() < MAX_ACTIONS) target.add(token);
        }
    }

    static final class AvatarCommand {
        enum Kind { INTERRUPT, ACT, SAY }

        final Kind kind;
        final String id;
        final boolean interrupt;
        final int holdMs;
        final List<String> actions;
        final AvatarCue cue;
        final String speechText;

        private AvatarCommand(
                Kind kind,
                String id,
                boolean interrupt,
                int holdMs,
                List<String> actions,
                AvatarCue cue,
                String speechText) {
            this.kind = kind;
            this.id = id != null && !id.trim().isEmpty() ? id.trim() : null;
            this.interrupt = interrupt;
            this.holdMs = normalizeDurationMs(holdMs);
            this.actions = sanitizeActions(actions);
            this.cue = cue != null && !cue.isEmpty() ? cue : null;
            this.speechText = speechText;
        }

        static AvatarCommand interrupt(String id) {
            return new AvatarCommand(Kind.INTERRUPT, id, true, 0, Collections.emptyList(), null, null);
        }

        static AvatarCommand act(String id, List<String> actions, int holdMs, boolean interrupt, AvatarCue cue) {
            return new AvatarCommand(Kind.ACT, id, interrupt, holdMs, actions, cue, null);
        }

        static AvatarCommand say(String id, String text, List<String> actions, AvatarCue cue) {
            return new AvatarCommand(Kind.SAY, id, false, 0, actions, cue, text == null ? "" : text);
        }
    }

    interface AvatarRenderer {
        RendererKind kind();
        void interrupt();
        void perform(List<String> actions, int holdMs, boolean interrupt, AvatarCue cue);
        void say(String id, String text, List<String> actions, AvatarCue cue);
    }

    private final Object lock = new Object();
    private final LinkedHashSet<String> seenCommandIds = new LinkedHashSet<>();
    private AvatarRenderer renderer;

    void setRenderer(AvatarRenderer renderer) {
        synchronized (lock) {
            this.renderer = renderer;
        }
    }

    RendererKind activeRendererKind() {
        synchronized (lock) {
            return renderer == null ? null : renderer.kind();
        }
    }

    boolean dispatch(AvatarCommand command) {
        if (command == null) return false;
        final AvatarRenderer target;
        synchronized (lock) {
            target = this.renderer;
            if (target == null) return false;
            if (command.id != null) {
                if (!seenCommandIds.add(command.id)) return false;
                while (seenCommandIds.size() > MAX_SEEN_IDS) {
                    String oldest = seenCommandIds.iterator().next();
                    seenCommandIds.remove(oldest);
                }
            }
        }
        switch (command.kind) {
            case INTERRUPT:
                target.interrupt();
                return true;
            case ACT: {
                List<String> effectiveActions = !command.actions.isEmpty()
                        ? command.actions
                        : (command.cue != null ? command.cue.fallbackActions() : Collections.emptyList());
                int effectiveHoldMs = command.holdMs > 0
                        ? command.holdMs
                        : (command.cue != null ? command.cue.durationMs : 0);
                if (target.kind() == RendererKind.BODY_API_2) {
                    if (effectiveActions.isEmpty() && !command.interrupt) return false;
                } else {
                    if (effectiveActions.isEmpty() && !command.interrupt && command.cue == null) return false;
                }
                target.perform(effectiveActions, effectiveHoldMs, command.interrupt, command.cue);
                return true;
            }
            case SAY: {
                List<String> effectiveActions = !command.actions.isEmpty()
                        ? command.actions
                        : (command.cue != null ? command.cue.fallbackActions() : Collections.emptyList());
                target.say(command.id, command.speechText == null ? "" : command.speechText, effectiveActions, command.cue);
                return true;
            }
            default:
                return false;
        }
    }

    static List<String> sanitizeActions(List<String> raw) {
        if (raw == null || raw.isEmpty()) return Collections.emptyList();
        ArrayList<String> out = new ArrayList<>(Math.min(raw.size(), MAX_ACTIONS));
        for (String item : raw) {
            String token = sanitizeActionToken(item);
            if (token == null) continue;
            out.add(token);
            if (out.size() >= MAX_ACTIONS) break;
        }
        return out.isEmpty() ? Collections.emptyList() : Collections.unmodifiableList(out);
    }

    static String sanitizeActionToken(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        return !trimmed.isEmpty() && ACTION_TOKEN_RE.matcher(trimmed).matches() ? trimmed : null;
    }

    static String sanitizeCueToken(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        return !trimmed.isEmpty() && CUE_TOKEN_RE.matcher(trimmed).matches() ? trimmed : null;
    }

    static String sanitizeLookAtTarget(String raw) {
        if (raw == null) return null;
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        return LOOK_AT_TARGETS.contains(normalized) ? normalized : null;
    }

    static double[] sanitizeLookAtCoords(double[] raw) {
        if (raw == null || (raw.length != 2 && raw.length != 3)) return null;
        for (double v : raw) {
            if (!Double.isFinite(v) || v < -10.0 || v > 10.0) return null;
        }
        return Arrays.copyOf(raw, raw.length);
    }

    static Map<String, Double> sanitizeBlendshapes(Map<String, Double> raw) {
        if (raw == null || raw.isEmpty()) return Collections.emptyMap();
        LinkedHashMap<String, Double> out = new LinkedHashMap<>();
        for (Map.Entry<String, Double> entry : raw.entrySet()) {
            String key = sanitizeCueToken(entry.getKey());
            Double value = entry.getValue();
            if (key == null || value == null || !Double.isFinite(value) || value < 0.0 || value > 1.0) continue;
            out.put(key, value);
            if (out.size() >= MAX_BLENDSHAPES) break;
        }
        return out.isEmpty() ? Collections.emptyMap() : Collections.unmodifiableMap(out);
    }

    static int normalizeDurationMs(int raw) {
        if (raw <= 0) return 0;
        if (raw < MIN_DURATION_MS) return MIN_DURATION_MS;
        return Math.min(raw, MAX_DURATION_MS);
    }
}
