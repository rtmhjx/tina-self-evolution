// The request names a target, never the host's acting identity or delegation.
export function assertLedgerWrite(agentId, targetAgentId, allowCrossLedgerWrite) {
  if (targetAgentId !== agentId && allowCrossLedgerWrite !== true) {
    throw Object.assign(new Error('The selected window is read-only for this agent'), {
      code: 'LEDGER_READ_ONLY', status: 403,
    });
  }
}
