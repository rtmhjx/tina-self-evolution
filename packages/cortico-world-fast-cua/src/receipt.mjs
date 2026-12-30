// The model's terminal command describes its own decision to stop. Only the
// driver can acknowledge input, and the caller owns the goal's acceptance test.
export function desktopReceipt(result, kind) {
  const steps = result.steps ?? [];
  const confirmed = result.earlierInput || result.windowActivated || result.activationDispatched === true
    || steps.some(s => s.executed && s.action?.type !== 'wait');
  const uncertain = result.activationDispatched === null || steps.some(s => s.dispatchUnknown);
  const dispatched = confirmed ? true : uncertain ? null : false;
  const receipt = (phase, outcome) => ({ ...result, kind, phase, outcome, dispatched, effect: 'unknown' });

  if (result.ok) {
    if (kind === 'observation') return receipt('completed', 'succeeded');
    if (result.dryRun && dispatched === false) return receipt('planned', 'pending');
    if (dispatched) return receipt('accepted', 'pending');
    return receipt('unknown', 'unknown');
  }
  if (uncertain) return receipt('unknown', 'unknown');
  const reason = result.reason || result.errorCode || result.error;
  if (reason === 'window_minimized_dry_run') return receipt('planned', 'pending');
  if (reason === 'permission_denied' || steps.some(s => s.permissionDenied)) return receipt('blocked', 'needs_permission');
  if (['missing_driver', 'missing_api_key', 'target_not_found', 'window_minimized', 'window_not_found',
    'driver_changed', 'world_stopped', 'disabled'].includes(reason)) return receipt('blocked', 'unavailable');
  if (/^(invalid_|INVALID_|driver_mismatch|aborted)/.test(reason)) return receipt('blocked', 'rejected');
  return receipt('failed', 'failed');
}
