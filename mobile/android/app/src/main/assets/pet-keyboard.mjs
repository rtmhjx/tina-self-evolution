/** A phone-local floor. Keyboard input only changes presentation, never the event stream. */
export function createPhoneFloor({ height, baseGap, layout, move, jump, land, now, schedule }) {
  let visible = false, keyboardGap = 0, override = null, fall = null, revision = 0;
  const naturalFloor = () => height() - Math.max(baseGap(), visible ? keyboardGap : 0);
  const floor = () => override === null ? naturalFloor() : override;

  function cancelFall() {
    revision++;
    fall = null;
    override = null;
  }
  function onFloor(position, oldFloor) {
    if (!position || position.pressing || position.mode === 'drag' || position.mode === 'air') return false;
    // Free-moving figures can be above the floor; do not pull them down from elsewhere.
    return typeof position.y !== 'number' || Math.abs(position.y - oldFloor) < 12;
  }
  function tick(time, expected) {
    if (!fall || expected !== revision) return;
    const position = layout();
    if (position?.pressing || position?.mode === 'drag' || position?.mode === 'air') {
      const before = floor();
      cancelFall();
      move(before, floor());
      return;
    }
    const dt = Math.min(.05, Math.max(0, (time - fall.last) / 1000));
    fall.last = time;
    fall.velocity += 2300 * dt;
    const target = naturalFloor();
    if (Math.abs(target - fall.target) > .5) { fall.target = target; fall.settledAt = null; }
    const before = floor();
    fall.y = Math.min(target, fall.y + fall.velocity * dt);
    override = fall.y;
    move(before, floor());
    if (target - fall.y <= .5) {
      if (fall.settledAt === null) fall.settledAt = time;
      if (!visible || time - fall.settledAt >= 180) {
        cancelFall();
        land();
        return;
      }
    } else fall.settledAt = null;
    schedule(next => tick(next, expected));
  }
  function receive(nextVisible, nextGap) {
    nextVisible = !!nextVisible;
    nextGap = nextVisible ? Math.max(0, Number(nextGap) || 0) : 0;
    const wasVisible = visible, oldGap = keyboardGap, before = floor();
    const opening = nextVisible && !wasVisible;
    const rising = nextVisible && (!wasVisible || nextGap > oldGap + 4);
    const falling = wasVisible && (!nextVisible || nextGap + 1 < oldGap);
    if (rising && fall) cancelFall();
    let started = false;
    if (falling && !fall && onFloor(layout(), before)) {
      override = before;
      fall = { y: before, velocity: 0, last: now(), target: before, settledAt: null };
      revision++;
      started = true;
    }
    visible = nextVisible;
    keyboardGap = nextGap;
    if (!fall) move(before, floor());
    if (opening && !layout()?.pressing && layout()?.mode !== 'drag') jump();
    if (started) { const expected = revision; schedule(t => tick(t, expected)); }
  }
  return { receive, gap: () => height() - floor(), state: () => ({ visible, keyboardGap, floor: floor(), falling: !!fall }) };
}
