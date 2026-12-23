// Compact single-line transient <!-- gauge: ... --> formatter aligned with cortico-world-peer-stream.
// Zero external dependencies; pure Node >= 24 ESM.

/**
 * Formats volatile runtime telemetry into a compact single-line HTML comment
 * for ephemeral tail-only injection without mutating system[0].
 *
 * @param {object} [snapshot]
 * @param {{ ctxRatio?: number | null, round?: number | null, maxRounds?: number | null, bgJobs?: Array<string | { id: string }> }} [opts]
 * @returns {string}
 */
export function renderPeerGauge(snapshot = {}, { ctxRatio = null, round = null, maxRounds = null, bgJobs = [] } = {}) {
  const parts = [];
  if (Number.isFinite(ctxRatio)) {
    parts.push(`ctx=${Math.round(ctxRatio * 100)}%`);
  }
  if (Number.isInteger(round) && Number.isInteger(maxRounds)) {
    parts.push(`round=${round}/${maxRounds}`);
  }
  const active = snapshot?.activeTask ?? (snapshot?.taskId ? snapshot : null);
  const epoch = snapshot?.epoch ?? active?.epoch ?? 0;
  const steers = snapshot?.unreadSteerCount ?? 0;
  if (active) {
    const rev = active.assignmentRev ?? snapshot?.assignmentRev ?? 0;
    const hop = active.hop ?? 0;
    const maxHops = active.maxHops ?? 10;
    const taskEpoch = active.epoch ?? epoch;
    parts.push(`peer=${active.taskId}(rev=${rev},hop=${hop}/${maxHops},epoch=${taskEpoch},steers=${steers})`);
  } else {
    parts.push(`peer=idle(epoch=${epoch},steers=${steers})`);
  }
  if (Array.isArray(bgJobs) && bgJobs.length > 0) {
    const ids = bgJobs.slice(0, 3).map((j) => (typeof j === 'string' ? j : j.id)).join(',');
    parts.push(`bgJobs=${bgJobs.length}(${ids})`);
  } else {
    parts.push('bgJobs=0');
  }
  return `<!-- gauge: ${parts.join(' ')} -->`;
}
