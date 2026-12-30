// Generated instructions belong to the mount. The shared archive can be read
// through several tool surfaces with different grants in the same session.
export const BASE_GUIDANCE = 'Memory records observations and judgments at the time. Archiving a claim neither validates a procedure nor grants access.';
export const GUIDANCE_RULES = Object.freeze({
  retrieveWhenNeeded: 'Past agreements, decisions and other windows are searchable.',
  verifyChanges: 'A source and its revisions can show changes or conflicts.',
  distinguishEvidence: 'Reports, observed results and inferences can be distinguished.',
  groundReusableNotes: 'Notes can cite conditions, evidence and exceptions.',
});

export function describeMemoryTools(tools, canvas = 'SELF.md', agentId) {
  const labels = {
    mem_search: 'search',
    mem_read: 'read by ref or Git revision',
    mem_note: 'save or edit a note',
    mem_ledger: agentId ? `task ledger for ${agentId}` : 'window task ledger',
    self_memory_patch: `edit ${canvas}`,
    mem_timeline: 'browse by time',
    mem_recall_unpromoted: 'find uncited sources',
    mem_bookmark: 'track an item',
  };
  return tools.filter(({ name }) => Object.hasOwn(labels, name))
    .map(({ name }) => `${name} (${labels[name]})`).join(', ');
}

export const TOOL_DESCRIPTIONS = Object.freeze({
  self_memory_patch: (file) => `Edit ${file}. Promote adds text. Rewrite archives replaced text. Evict archives removed text.`,
  mem_search: 'Find notes, dialogue and tool events. Empty query lists recent items.',
  mem_ledger: 'Read or edit a window ledger.',
  mem_read: (file) => `Read src:ID, note:ID, bot:ID, ${file}, ref:guide or ref:seed. Continue at nextOffset.`,
  mem_note: 'Create or edit a Git note. Archiving records a claim without validating it.',
  mem_note_v2: 'Create or edit a Git note or todo. Archiving records a claim without validating it.',
  mem_recall_unpromoted: (file) => `List recent conversation turns without a citation in a note or ${file}. Automation is excluded by default.`,
  mem_bookmark: 'Record a watchlist item or update its state by bookmarkId.',
  mem_timeline: 'Browse dated sources and notes across notebooks. nextCursor identifies the next page.',
  end_turn: 'End the current turn.',
});

export const LEGACY_TOOL_HINTS = Object.freeze({
  mem_timeline: 'mem_search with no query lists recent records.',
  mem_recall_unpromoted: 'mem_search with unreferenced=true lists uncited sources.',
  mem_bookmark: 'mem_note with kind=todo creates or updates a task.',
});

export const TOOL_RECEIPTS = Object.freeze({
  truncated: 'Some results exceeded maxChars.',
  ledgerUsage: 'Ledger use is at least 85%.',
  alias: (field) => `Used ${field} as content.`,
});

export const RUNTIME = Object.freeze({
  rounds: (hint, hard) => (hard ? `A turn allows up to ${hard} rounds and can end with end_turn or no further calls.`
    : 'A turn can end with end_turn or no further calls.')
    + (hint > 0 ? ` Round ${hint} includes a reminder.` : ''),
  reminder: (hint, hard) => hard ? `Round ${hint} of ${hard}.` : `Round ${hint}.`,
  pressure: (used, soft, hard) => `[system] Context pressure. About ${used}k tokens used. Soft limit ${soft}k, hard limit ${hard}k. The next batch triggers handoff if still over the soft limit. No write is required.`,
  recovered: (count, seconds) => `[system] Runtime recovered after ${count} stalls over about ${seconds} seconds.`,
  ledger: (ledger) => `## Window ledger (${ledger.path} · ref=bot:${ledger.agentId}${ledger.revision ? ` · revision ${ledger.revision}` : ''})`,
  excerpts: '## Recent excerpts from other windows\nThese are historical statements. References point to the full records.',
});

export const HANDOFF = Object.freeze({
  summary: 'Use the source language. Useful context includes current work, decisions, constraints, remaining questions, evidence and source references. Distinguish observations from inferences.',
  title: 'Self-Mem handoff',
  index: (ref) => `Handoff index ${ref}`,
  window: (current, next, count) => `Self-Mem handoff #${current} → #${next} · ${count} source records`,
  ledger: (id) => `Window ledger (bot:${id})`,
  ledgerTail: (id) => `Ledger excerpt. Full record at bot:${id}.\n`,
  notes: 'Recent notes',
  windowNotes: 'Notes changed in this window',
  longNotes: 'Long-term and daily notes',
  general: 'Other recent notes',
  watch: 'Watchlist',
  human: 'Conversation',
  system: 'Background and system events',
  tools: 'Recent tool activity',
  previous: (ref) => `Previous handoff ${ref}`,
  clipped: '\n… Truncated.',
});
