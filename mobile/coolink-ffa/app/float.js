/**
 * The WebView is a fixed drawing surface. As in CooDock's phone-layout, report
 * just the individual touch targets, in viewport coordinates. Never join the
 * empty space between the figure, bubbles and tools into a touchable window.
 */
const SLOP = 3, SHRINK_MS = 180;

function clip(x, y, w, h, width, height) {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const l = Math.max(0, Math.floor(x)), t = Math.max(0, Math.floor(y));
  const r = Math.min(width, Math.ceil(x + w)), b = Math.min(height, Math.ceil(y + h));
  return r > l && b > t ? { x: l, y: t, w: r - l, h: b - t } : null;
}

// Same intersection as onBody in body-host.js. Shadows and the feet below
// the hit circles need no window. The final circle test still runs in stage.
export function bodyRect(layout, width, height) {
  const box = layout?.box;
  if (!box) return null;
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const c of layout.hit) {
    if (!(c.r > 0)) continue;
    l = Math.min(l, c.x - c.r); t = Math.min(t, c.y - c.r);
    r = Math.max(r, c.x + c.r); b = Math.max(b, c.y + c.r);
  }
  l = Math.max(l, box.x); t = Math.max(t, box.y);
  r = Math.min(r, box.x + box.w); b = Math.min(b, box.y + box.h);
  return clip(l, t, r - l, b - t, width, height);
}

// Compare edges against the last *published* rectangle, so small movements
// accumulate. Never leave a hidden control or a large stale target in place.
export function stableRect(old, next, state, now) {
  if (old && next) {
    const d = [old.x - next.x, old.y - next.y, next.x + next.w - old.x - old.w, next.y + next.h - old.y - old.h];
    const delta = Math.max(...d.map(Math.abs));
    if (delta <= SLOP) { state.since = null; return old; }
    if (delta <= 10 && Math.max(...d) <= 0) {
      state.since ??= now;
      if (now - state.since < SHRINK_MS) return old;
    }
  }
  state.since = null;
  return next;
}

function control(el, w, h) {
  if (!el || el.hidden || el.matches('.status, .talk, .fading, .away, .leaving')) return null;
  const r = el.getBoundingClientRect();
  return clip(r.left, r.top, r.width, r.height, w, h);
}

export function createFloat({ stage, parts, frame }) {
  let session = 0, timer = 0, raf = 0, last, changedAt = 0, movingUntil = 0;
  const states = Array.from({ length: 2 + parts.length }, () => ({}));
  const observer = new MutationObserver(() => wake());

  function tick(now) {
    raf = 0;
    if (!session || document.hidden) return;
    const w = innerWidth, h = innerHeight, layout = stage.layout;
    if (!stage.held && w > 0 && h > 0) {
      const pet = bodyRect(layout, w, h);
      const ui = parts.map(el => control(el, w, h));
      ui.push(ui[0] && control(parts[0].querySelector(':scope > .b-side'), w, h));
      const previous = last?.w === w && last.h === h ? last.rects : null;
      const rects = [pet, ...ui].map((r, i) => stableRect(previous?.[i], r, states[i], now));
      if (!previous || rects.some((r, i) => r !== previous[i])) {
        last = { w, h, rects };
        changedAt = now;
        frame({ session, viewportW: w, viewportH: h, pet: rects[0], ui: rects.slice(1) });
      }
    }
    const active = now < movingUntil || layout?.moving || !parts[2].hidden || !parts[3].hidden;
    timer = setTimeout(wake, active ? 45 : now - changedAt < 1500 ? 120 : 800);
  }
  function wake() {
    if (!session || raf || document.hidden) return;
    clearTimeout(timer);
    raf = requestAnimationFrame(tick);
  }
  function refresh() { last = null; wake(); }
  function stop() {
    session = 0;
    last = null;
    movingUntil = 0;
    clearTimeout(timer); cancelAnimationFrame(raf); raf = 0;
    observer.disconnect();
    document.removeEventListener('visibilitychange', refresh);
    removeEventListener('resize', refresh);
    removeEventListener('pointerup', wake);
    removeEventListener('pointercancel', wake);
  }
  function start(id) {
    stop();
    session = id;
    for (const part of parts) observer.observe(part, { attributes: true, attributeFilter: ['hidden', 'class'] });
    document.addEventListener('visibilitychange', refresh);
    addEventListener('resize', refresh);
    addEventListener('pointerup', wake);
    addEventListener('pointercancel', wake);
    refresh();
  }
  function moving() {
    const now = performance.now();
    if (now >= movingUntil) wake();
    movingUntil = now + 600;
  }
  return { start, stop, wake, refresh, moving };
}

// Adapted from CooDock pet-keyboard.mjs. Use the existing stage clock for
// gravity. IME progress already includes the platform's opening animation.
export function createPhoneFloor() {
  let gap = 0, target = 0, velocity = 0;
  return {
    receive(px, animating) {
      if (!Number.isFinite(px) || px < 0) return;
      if (px && target && Math.abs(px - target) < 2) return;
      if (px > target) {
        velocity = 0;
        if (animating) gap = Math.max(gap, px);
      }
      target = px;
    },
    step(dt, held) {
      if (held || Math.abs(target - gap) < .5) { gap = target; velocity = 0; }
      else if (target > gap) gap = target + (gap - target) * Math.exp(-28 * dt);
      else { velocity += 2300 * dt; gap = Math.max(target, gap - velocity * dt); }
      return gap;
    },
    reset() { gap = target = velocity = 0; },
  };
}
