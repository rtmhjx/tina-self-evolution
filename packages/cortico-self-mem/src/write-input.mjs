/** Validate the caller's values before defaults, trimming or transport can turn them into a deletion. */
const fail = (code, message) => Object.assign(new Error(message), { code });

export function ledgerText(value, action, field = 'newText') {
  if (value === undefined) throw fail('MISSING_LEDGER_TEXT', `${action} requires "${field}".`);
  if (typeof value !== 'string') throw fail('INVALID_LEDGER_TEXT', `"${field}" must be a string.`);
  if (!value.trim() && (action === 'append' || value !== '')) {
    throw fail('EMPTY_NEW_TEXT', action === 'append'
      ? `Append requires nonempty "${field}".`
      : `Use an explicit "${field}": "" to delete the selected content.`);
  }
  return value;
}

export function validateExpectedRevision(value, legacy = true) {
  // v1 clients sent an empty default even when no condition was requested.
  if (value === undefined || (legacy && value === '')) return;
  if (typeof value !== 'string' || !value.trim()) {
    throw fail('INVALID_EXPECTED_REVISION', 'Use the ledger revision returned by read or omit expectedRevision.');
  }
}

export function checkLedgerRevision(expected, current) {
  if (expected && expected.trim() !== current) {
    throw Object.assign(fail('LEDGER_REVISION_CONFLICT', 'Ledger changed. Read it again before retrying.'), {
      currentRevision: current,
    });
  }
}

function alias(value, other) {
  if (value !== undefined && other !== undefined && value !== other) {
    throw fail('CONFLICTING_LEDGER_FIELDS', 'Supply one spelling of each ledger field.');
  }
  return value === undefined ? other : value;
}

export function ledgerWriteArgs(action, args, surface = 'v1') {
  const field = surface === 'v2' ? 'text' : 'newText';
  const newText = ledgerText(alias(args.newText, args.text), action, field);
  const oldText = alias(args.oldText, args.old);
  if (action === 'set' && (typeof args.section !== 'string' || !args.section.trim().replace(/^#+\s*/, ''))) {
    throw fail('SECTION_REQUIRED', 'Set requires a section heading.');
  }
  if (action === 'replace') {
    if (args.section !== undefined && args.section !== '') {
      throw fail('CONFLICTING_LEDGER_MODE', 'Use set to edit a section. Replace selects a passage or the entire ledger.');
    }
    if (oldText !== undefined && (typeof oldText !== 'string' || (oldText !== '' && !oldText.trim()))) {
      throw fail('INVALID_LEDGER_TARGET', 'Specify a passage or use "*" for the entire ledger.');
    }
  }
  validateExpectedRevision(args.expectedRevision, surface === 'v1');
  return { newText, oldText, expectedRevision: args.expectedRevision };
}

export function emptyNoteError({ body, text }) {
  const aliases = { body, text };
  const wrong = Object.keys(aliases).find((key) => typeof aliases[key] === 'string' && aliases[key].trim());
  return fail('EMPTY_NOTE', wrong
    ? `Note content cannot be empty (got "${wrong}"; pass "content" instead)`
    : 'Note content cannot be empty (pass non-empty "content", or "section" + "content": "" to delete a section)');
}

export function noteBody({ content, section, body, text }) {
  if (content !== undefined && typeof content !== 'string') {
    throw fail('INVALID_CONTENT', 'Note "content" must be a string.');
  }
  if (typeof section === 'string' && section.trim() && content === '') return content;
  if (!content?.trim()) throw emptyNoteError({ body, text });
  return content;
}
