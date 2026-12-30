/**
 * Single source of truth for SelfMem operation & tool parameters.
 * Drives v1/v2 model tool JSON Schemas, HTTP route decoding, and RemoteSelfMemClient encoding.
 */

export const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
export const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
export const HORIZON_ENUM = ['evergreen', 'daily', 'operational', 'ephemeral'];

const TOOL_TO_OP = Object.freeze({
  self_memory_patch: 'patchSelf',
  mem_search: 'search',
  mem_ledger: 'patchLedger',
  mem_read: 'readRef',
  mem_note: 'addNote',
  mem_recall_unpromoted: 'recallUnpromoted',
  mem_bookmark: 'addBookmark',
  mem_timeline: 'timeline',
});

export const SELF_MEM_API = Object.freeze({
  patchSelf: {
    method: 'POST', path: '/v1/self/patch', passthroughBody: true,
    tools: { v1: { name: 'self_memory_patch', required: ['action', 'reason'] }, v2: { name: 'self_memory_patch', required: ['action', 'reason'] } },
    params: {
      action: { type: 'enum', values: ['promote', 'rewrite', 'evict'], v1: 'Promote adds newText, rewrite replaces oldText and archives it, and evict moves oldText into a note.', v2: true },
      heading: { type: 'string', v1: 'Optional target heading for promote. A missing heading is created. Without a heading newText is appended.', v2: 'Promote under this heading.' },
      oldText: { type: 'string', v1: 'Exact canvas text for rewrite or evict. An asterisk selects the entire canvas.', v2: 'Match text or * for all.' },
      newText: { type: 'string', v1: 'Text for promote or rewrite. A statement may include citations like [src:ID] or [note:ID].', v2: 'Add or replace with this.' },
      leavePointer: { type: 'string', v1: 'Optional marker left in the canvas on evict. The new note reference is attached automatically.', v2: 'Marker after evict.' },
      sourceRef: { type: 'string', v1: 'Optional source or note reference, such as src:ID or note:ID.', v2: 'Source or note ref.' },
      reason: { type: 'string', v1: 'Reason for this revision.', v2: 'Revision rationale.' },
      agentId: { type: 'string' },
      operationId: { type: 'string' },
    },
  },
  search: {
    method: 'GET', path: '/v1/search', keepEmptyQuery: ['q'],
    tools: { v1: { name: 'mem_search' }, v2: { name: 'mem_search' } },
    params: {
      query: { type: 'string', queryKey: 'q', queryAliases: ['q', 'query'], default: '', emptyAs: '', v1: 'Search phrase. Leave blank to browse recent records.', v2: 'Phrase. Blank for recent.' },
      scope: { type: 'enum', values: ['all', 'notes', 'talk', 'work', 'archive'], default: 'all', v1: 'All combines notes, dialogue and selected tools. Talk covers dialogue, work covers tools and events, archive covers imported material and handoffs.', v2: 'Talk is dialogue, work is events, archive includes handoffs.' },
      since: { type: 'string', default: null, v2: 'ISO start, inclusive.' },
      until: { type: 'string', default: null, v2: 'ISO end, inclusive.' },
      channel: { type: 'string', default: null, v1: 'Source channel filter, such as mobile or cortico.', v2: 'Source channel.' },
      agentId: { type: 'string', default: null, v1: 'Source window filter. Defaults to all windows.', v2: 'Window filter.' },
      unreferenced: { type: 'boolean', v2: 'Uncited conversation turns.' },
      status: { type: 'enum', values: ['open', 'done', 'dropped', 'any'], v2: 'Filter todos. Default excludes dropped.' },
      horizon: { type: 'enum', values: HORIZON_ENUM, default: null, csvArray: true, v1: 'Filter notes by their time horizon.' },
      excludeHorizon: { type: 'string', default: null, csvArray: true },
      excludeAutomation: { type: 'boolean', default: false, encodeTrueOnly: true, v1: 'Exclude automated background events from work results. Defaults to false.' },
      includeDismissed: { type: 'boolean', default: false, encodeTrueOnly: true, v1: 'Include dismissed bookmarks in notes results. Defaults to false.' },
      includeReasoning: { type: 'boolean', default: false, strictOneTrue: true },
      retrieval: { type: 'string', default: 'auto' },
      legacyScope: { type: 'string', emptyAs: null, keepNullIfMissing: true },
      entryKind: { type: 'string', default: null },
      excludeKind: { type: 'string', default: null },
      limit: { type: 'integer', default: 12, v1: 'At most 1 to 50 hits. Defaults to 12.', v2: '1–50, default 12.' },
      cursor: { type: 'string', v2: 'Previous nextCursor.' },
      compact: { type: 'boolean', v1: 'Compact results by default. Set false to include full fields and references.' },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 24000 }, v1: 'Reply budget in characters. Default 6000, maximum 24000. Omitted counts hits beyond the budget.', v2: 'Reply character limit.' },
    },
  },
  timeline: {
    method: 'GET', path: '/v1/timeline',
    tools: { v1: { name: 'mem_timeline' } },
    params: {
      notebook: { type: 'enum', values: ['all', 'daily', 'ops', 'watchlist'], default: 'all', v1: 'Browse all records, daily notes, operating history or the bookmark watchlist.' },
      includeSources: { type: 'boolean', default: true, v1: 'Include source events and messages by default. Ignored for watchlist.' },
      includeNotes: { type: 'boolean', default: true, v1: 'Include notes, revisions and bookmarks by default.' },
      excludeAutomation: { type: 'boolean', default: null, nullableBool: true, v1: 'Filter background and system events. On by default for daily, off for ops and all.' },
      bookmarkStatus: { type: 'enum', values: ['watching', 'promoted', 'dismissed', 'all'], default: 'watching', v1: 'Filter the watchlist. Defaults to watching. Use all for every state.' },
      includeUndated: { type: 'boolean', default: false, boolOrRaw: true, v1: 'Include older records without timestamps. Defaults to false.' },
      maxScanSources: { type: 'integer' },
      since: { type: 'string', default: null, v1: 'Inclusive ISO timestamp for the start of the interval.' },
      until: { type: 'string', default: null, v1: 'Inclusive ISO timestamp for the end of the interval.' },
      cursor: { type: 'string', v1: 'The nextCursor value returned on the previous page.' },
      beforeCreatedAt: { type: 'string', default: null },
      beforeCreatedAtMs: { type: 'integer', default: null },
      beforeRef: { type: 'string', default: null },
      agentId: { type: 'string', default: null, v1: 'Restrict results to a window ID.' },
      channel: { type: 'string', default: null, v1: 'Restrict source records to a channel.' },
      limit: { type: 'integer', v1: 'Number of entries, 1 to 100. Defaults to 20.' },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 16000 }, v1: 'Reply budget in characters. Default 6000, maximum 16000.' },
    },
  },
  recallUnpromoted: {
    method: 'GET', path: '/v1/recall-unpromoted',
    tools: { v1: { name: 'mem_recall_unpromoted' } },
    params: {
      limit: { type: 'integer', v1: 'Maximum number of items, 1 to 100. Defaults to 15.' },
      scanLimit: { type: 'integer', v1: 'Maximum recent records to scan, 1 to 2000. Defaults to 300.' },
      channel: { type: 'string', default: null, v1: 'Restrict results to a source channel.' },
      agentId: { type: 'string', default: null, v1: 'Restrict results to a window ID.' },
      excludeAutomation: { type: 'boolean', default: true, v1: 'Exclude automated activity and daemon records by default.' },
      cursor: { type: 'string', v1: 'The nextCursor value returned on the previous page.' },
      beforeCreatedAt: { type: 'string', default: null },
      beforeRowid: { type: 'integer', default: null },
      beforeCreatedAtMs: { type: 'integer', default: null },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 16000 }, v1: 'Reply budget in characters. Default 6000, maximum 16000.' },
    },
  },
  readRef: {
    method: 'GET', path: '/v1/read', keepEmptyQuery: ['ref', 'rev'],
    tools: { v1: { name: 'mem_read', required: ['ref'] }, v2: { name: 'mem_read', required: ['ref'] } },
    params: {
      ref: { type: 'string', default: '', emptyAs: '', v1: 'A source, note, canvas, window ledger, guide or seed reference. Short source references from search work directly.', v2: 'Full or short ref.' },
      around: { type: 'integer', v2: 'Neighbors per side, 0–40.' },
      includeNeighbors: { type: 'integer', default: 3, v1: 'Number of nonempty messages on either side of a source in the same session, 0 to 40. Defaults to 3.' },
      fullNeighbors: { type: 'boolean', default: true, optBoolEncode: true, v1: 'Return full neighboring messages. Defaults to excerpts of up to 240 characters each.' },
      includeReasoning: { type: 'boolean', default: true, defaultTrueUnlessZeroFalse: true, v1: 'Include a recorded provider trace when available. Defaults to false.' },
      includeOriginal: { type: 'boolean', default: true, optBoolEncode: true, v1: 'Include the original record and its metadata. Defaults to false.' },
      startLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'First line of a note, ledger or canvas, counting from one.' },
      endLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'Final line of a note, ledger or canvas, inclusive.' },
      tailLines: { type: 'integer' },
      includeAllRevisions: { type: 'boolean', default: true, optBoolEncode: true, v1: 'Include up to 20 note revisions with full commit IDs. Defaults to the latest three compact entries.' },
      offset: { type: 'integer', v1Extra: { minimum: 0 }, v1: 'Resume at the previous nextOffset, measured in characters.', v2: 'Previous nextOffset.' },
      lines: { type: 'string', v2: 'Line range, e.g. 2-4 or -3.' },
      rev: { type: 'string', default: 'HEAD', emptyAs: '', v1: 'Git snapshot for a versioned reference. Omit for the current version.', v2: 'Git commit. Omit for latest.' },
      detail: { type: 'enum', values: ['text', 'reasoning', 'audit'], v2: 'Audit includes original and history.' },
    },
  },
  addNote: {
    method: 'POST', path: '/v1/notes', passthroughBody: true,
    tools: { v1: { name: 'mem_note' }, v2: { name: 'mem_note' } },
    params: {
      id: { type: 'string', v2: 'Note ID. Omit to create.' },
      noteId: { type: 'string', v1: 'Stable note ID for later revisions. Earlier versions remain in Git.' },
      title: { type: 'string', v1: 'Optional title. Append or section edits preserve the previous title by default.', v2: 'Optional title.' },
      content: { type: 'string', v1: 'Required for section edits. Only content="" deletes the section.', v2: 'Required for section edits. Only "" deletes the section.' },
      append: { type: 'boolean', v2Type: 'string', coerceBoolInBody: true, v1: 'Append content to an existing note and merge references and tags.', v2: 'Text to append.' },
      section: { type: 'string', v1: 'Replace a Markdown section by heading, or create it if absent. A section edit and an append are mutually exclusive.', v2: 'Heading to edit. Excludes append.' },
      kind: { type: 'enum', values: ['note', 'todo'], v2: 'Defaults to note.' },
      status: { type: 'enum', values: ['open', 'done', 'dropped'], v2: 'Todo state.' },
      keep: { type: 'enum', values: ['long', 'working', 'scratch'], v2: 'Note horizon.' },
      refs: { type: 'string[]', v1: 'References to sources or notes. Abbreviated source references are expanded when resolvable.', v2: 'Source or note refs.' },
      tags: { type: 'string[]', v1: 'Optional tags for indexing.' },
      horizon: { type: 'enum', values: HORIZON_ENUM, v1: 'Evergreen for enduring context, daily for journal entries, operational for ongoing work, ephemeral for temporary observations.' },
    },
  },
  addBookmark: {
    method: 'POST', path: '/v1/bookmarks', passthroughBody: true,
    tools: { v1: { name: 'mem_bookmark' } },
    params: {
      bookmarkId: { type: 'string', v1: 'Existing bookmark to update. Accepts a bare ID, note:ID or bookmark:ID.' },
      title: { type: 'string', v1: 'Optional title. Defaults to the original title when editing or the first 36 characters when creating.' },
      content: { type: 'string', v1: 'Required for creation. Omit on a status update to keep the previous body.' },
      refs: { type: 'string[]', v1: 'Optional list of source or note references.' },
      status: { type: 'enum', values: ['watching', 'promoted', 'dismissed'], v1: 'Watching by default. Promoted records have a destination. Dismissed records are hidden in ordinary search and handoff.' },
      promotedTo: { type: 'string', v1: 'Optional reference to the destination of a promoted item.' },
      tags: { type: 'string[]', v1: 'Optional tags for indexing.' },
    },
  },
  readLedger: {
    method: 'GET', path: '/v1/ledger', keepEmptyQuery: ['agentId'],
    params: {
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote', bodyOrQuery: true },
      startLine: { type: 'integer', bodyOrQuery: true },
      endLine: { type: 'integer', bodyOrQuery: true },
      tailLines: { type: 'integer', bodyOrQuery: true },
    },
  },
  patchLedger: {
    method: 'POST', path: '/v1/ledger',
    tools: { v1: { name: 'mem_ledger', required: ['action'] }, v2: { name: 'mem_ledger', required: ['action'] } },
    params: {
      action: { type: 'enum', values: ['read', 'set', 'append', 'replace'], bodyAliases: ['action', 'mode'], encodeFrom: 'mode', remoteDefault: 'replace', v1: 'Read the ledger, set a section from newText, append newText or replace oldText. Set with empty newText removes that section.', v2: 'Set edits a section. Replace edits a passage or the whole ledger.' },
      section: { type: 'string', default: '', v1: 'Heading without the Markdown prefix, required for set.', v2: 'Heading required for set.' },
      text: { type: 'string', v2: 'Required for writes. "" deletes the selection. Append needs nonempty text.' },
      old: { type: 'string', v2: 'Passage for replace. Omitted, "" or "*" selects the whole ledger.' },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote', bodyOrQuery: true, v1: true, v2: true, crossWrite: 'Target window. Shared writes enabled.', ownWrite: 'Other windows are read-only.' },
      oldText: { type: 'string', v1: 'Passage for replace. Omitted, "" or "*" selects the whole ledger.' },
      newText: { type: 'string', v1: 'Required for writes. "" deletes the selected section, passage or whole ledger. Append needs nonempty text.' },
      summary: { type: 'string', default: '', v1: 'Optional one-line description of the change.' },
      expectedRevision: { type: 'string', v1: 'Only write if the ledger still matches the revision returned by a previous read.', v2: 'Write only if revision from read still matches.' },
      reason: { type: 'string', default: 'http_ledger_patch', remoteDefault: 'agent_ledger_patch' },
      startLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'First line to read, counting from one.' },
      endLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'Last line to read, inclusive.' },
      tailLines: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'Read the final N lines only.' },
    },
  },
  getSystemBlock: {
    method: 'GET', path: '/v1/self',
    params: {
      sessionId: { type: 'string', default: null },
      sourceSessionId: { type: 'string', queryFallback: 'sessionId' },
      channel: { type: 'string', default: null },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      forceRefresh: { type: 'boolean', queryKey: 'refresh', strictOneTrue: true, encodeAsOneOrEmpty: true, default: false },
      includeSeed: { type: 'boolean', optBoolEncode: true },
      includeGuide: { type: 'boolean', optBoolEncode: true },
      includeLedger: { type: 'boolean', optBoolEncode: true },
      includePulse: { type: 'boolean', optBoolEncode: true },
      includeFooter: { type: 'boolean', optBoolEncode: true },
      ledgerAgentId: { type: 'string', default: '', emptyAs: '' },
    },
  },
  getTailBlock: {
    method: 'GET', path: '/v1/tail',
    params: {
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      sourceSessionId: { type: 'string', queryAliases: ['sourceSessionId', 'sessionId'], default: null },
      channel: { type: 'string', default: null },
      pulseLimit: { type: 'integer' },
      includePulse: { type: 'boolean', default: true, optBoolEncode: true },
      includeFooter: { type: 'boolean', default: true, optBoolEncode: true },
      includeLedger: { type: 'boolean', default: false, optBoolEncode: true },
      ledgerAgentId: { type: 'string', default: '', emptyAs: '' },
      extraFooter: { type: 'string', default: '', emptyAs: '' },
    },
  },
  refreshSession: {
    method: 'POST', path: '/v1/self/refresh',
    params: {
      sessionId: { type: 'string', default: null },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      sourceSessionId: { type: 'string', bodyFallback: 'sessionId' },
      channel: { type: 'string', default: null },
    },
  },
  stats: {
    method: 'GET', path: '/v1/stats',
    params: {
      excludeAgent: { type: 'string', default: null },
      excludeSession: { type: 'string', default: null },
      excludeChannel: { type: 'string', default: null },
      includePulse: { type: 'boolean', default: true, encodeFalseAsZero: true },
    },
  },
  ingestSource: {
    method: 'POST', path: '/v1/sources', passthroughBody: true,
    params: {
      sourceId: { type: 'string' }, agentId: { type: 'string' }, sessionId: { type: 'string' },
      channel: { type: 'string' }, role: { type: 'string' }, content: { type: 'string' },
      reasoning: { type: 'string' }, kind: { type: 'string' }, createdAt: { type: 'string' },
    },
  },
  ingestSources: {
    method: 'POST', path: '/v1/sources',
    params: { items: { type: 'array' } },
  },
  history: {
    method: 'GET', path: '/v1/history',
    params: { limit: { type: 'integer', default: 20 } },
  },
  rollback: {
    method: 'POST', path: '/v1/rollback', passthroughBody: true,
    params: {
      commit: { type: 'string' },
      confirm: { type: 'boolean', remoteDefault: true },
      reason: { type: 'string' },
      agentId: { type: 'string' },
    },
  },
});

function resolveOpSpec(opOrTool, registry = SELF_MEM_API) {
  if (registry[opOrTool]) return { opName: opOrTool, spec: registry[opOrTool] };
  const mapped = TOOL_TO_OP[opOrTool];
  if (mapped && registry[mapped]) return { opName: mapped, spec: registry[mapped] };
  for (const [opName, spec] of Object.entries(registry)) {
    if (spec.tools?.v1?.name === opOrTool || spec.tools?.v2?.name === opOrTool) {
      return { opName, spec };
    }
  }
  throw Object.assign(new Error(`Unknown SelfMem operation or tool: ${opOrTool}`), { code: 'UNKNOWN_SCHEMA_OP' });
}

export function buildToolSchema(opOrTool, { surface = 'v1', registry = SELF_MEM_API, allowCrossLedgerWrite = surface === 'v1' } = {}) {
  const { spec } = resolveOpSpec(opOrTool, registry);
  const toolMeta = spec.tools?.[surface] || {};
  const properties = {};
  for (const [name, p] of Object.entries(spec.params || {})) {
    const desc = p.ownWrite ? (allowCrossLedgerWrite === true ? p.crossWrite : p.ownWrite) : p[surface];
    if (!desc) continue;
    const rawType = (surface === 'v2' && p.v2Type) ? p.v2Type : p.type;
    const extra = surface === 'v1' ? p.v1Extra : p.v2Extra;
    const entry = {};
    if (rawType === 'enum') {
      entry.type = 'string';
      if (typeof desc === 'string') entry.description = desc;
      entry.enum = p.values;
    } else if (rawType === 'string[]') {
      entry.type = 'array';
      if (typeof desc === 'string') entry.description = desc;
      entry.items = { type: 'string' };
    } else {
      entry.type = rawType;
      if (typeof desc === 'string') entry.description = desc;
    }
    if (extra) Object.assign(entry, extra);
    properties[name] = entry;
  }
  return {
    type: 'object',
    ...(toolMeta.required?.length ? { required: [...toolMeta.required] } : {}),
    properties,
  };
}

function buildQuery(entries, keepEmpty = []) {
  const qs = new URLSearchParams();
  const keep = new Set(keepEmpty);
  for (const [k, v] of Object.entries(entries)) {
    if (v === undefined || v === null) continue;
    if (v === '' && !keep.has(k)) continue;
    qs.set(k, String(v));
  }
  return qs.size ? `?${qs}` : '';
}

export function parseHttpParams(opName, { searchParams, body = {}, defaults = {} } = {}, registry = SELF_MEM_API) {
  const { spec } = resolveOpSpec(opName, registry);
  const sp = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams || '');
  const isGet = spec.method === 'GET';
  const out = spec.passthroughBody && !isGet ? { ...body } : {};

  for (const [name, p] of Object.entries(spec.params || {})) {
    const def = Object.hasOwn(defaults, name) ? defaults[name] : p.default;
    const hasBodyOrQueryVal = Boolean(
      p.bodyOrQuery && body && body[name] !== undefined && body[name] !== null && body[name] !== '',
    );
    const readFromQuery = p.bodyOrQuery ? !hasBodyOrQueryVal : isGet;
    if (readFromQuery) {
      const keys = p.queryAliases || [p.queryKey || name];
      let raw = null;
      let present = false;
      for (const k of keys) {
        if (sp.has(k)) { present = true; raw = sp.get(k); break; }
      }
      if (!present && p.queryFallback && sp.has(p.queryFallback)) {
        present = true;
        raw = sp.get(p.queryFallback);
      }
      if (p.type === 'boolean') {
        if (p.defaultTrueUnlessZeroFalse) {
          out[name] = !['0', 'false'].includes(raw);
        } else if (p.strictOneTrue) {
          out[name] = ['1', 'true'].includes(String(raw ?? '').toLowerCase());
        } else if (p.nullableBool) {
          const ne = raw !== null && raw !== '' ? raw : null;
          out[name] = ne === null || ne === 'null' ? def : TRUE_VALUES.has(String(raw).toLowerCase());
        } else if (p.boolOrRaw) {
          const ne = raw !== null && raw !== '' ? raw : null;
          const low = ne?.trim().toLowerCase();
          out[name] = ne === null ? def : TRUE_VALUES.has(low) ? true : FALSE_VALUES.has(low) ? false : ne;
        } else {
          out[name] = present ? TRUE_VALUES.has(String(raw).toLowerCase()) : def;
        }
      } else if (p.type === 'integer') {
        const ne = raw !== null && raw !== '' ? raw : null;
        out[name] = ne !== null ? Number(ne) : def;
      } else {
        if (!present) {
          out[name] = p.keepNullIfMissing ? null : def;
        } else if (raw === '') {
          out[name] = Object.hasOwn(p, 'emptyAs') ? p.emptyAs : (def ?? null);
        } else {
          out[name] = raw;
        }
      }
    } else {
      const keys = p.bodyAliases || [name];
      let val;
      for (const k of keys) {
        if (body && body[k] !== undefined) { val = body[k]; break; }
      }
      if (val === undefined && p.bodyFallback && body && body[p.bodyFallback] !== undefined) {
        val = body[p.bodyFallback];
      }
      if (val !== undefined) {
        out[name] = (p.coerceBoolInBody && p.type === 'boolean') ? Boolean(val) : val;
      } else if (!spec.passthroughBody || def !== undefined) {
        out[name] = def;
      }
    }
  }
  return out;
}

export function encodeRemoteParams(opName, args = {}, options = {}) {
  const registry = options?.registry || (options && options.search ? options : SELF_MEM_API);
  const { spec } = resolveOpSpec(opName, registry);
  if (spec.method === 'GET') {
    const entries = {};
    for (const [name, p] of Object.entries(spec.params || {})) {
      const key = p.queryKey || name;
      let val = args[name];
      if (val === undefined && p.queryFallback && args[p.queryFallback] !== undefined) {
        val = args[p.queryFallback];
      }
      if (val === undefined && p.remoteDefault !== undefined) val = p.remoteDefault;
      if (val === undefined && p.default !== undefined && (p.encodeFalseAsZero || p.encodeAsOneOrEmpty || !p.optBoolEncode)) {
        if (p.type === 'boolean' && !p.optBoolEncode && !p.nullableBool && !p.boolOrRaw) val = p.default;
        else if (name === 'ref' || name === 'query' || name === 'notebook' || name === 'bookmarkStatus' || name === 'scope' || name === 'retrieval' || name === 'rev' || name === 'includeNeighbors' || name === 'limit') {
          if (args[name] === undefined && p.default !== null) val = p.default;
        }
      }
      if (p.csvArray && Array.isArray(val)) val = val.join(',');
      if (p.type === 'boolean') {
        if (p.encodeFalseAsZero) val = val === false ? '0' : '';
        else if (p.encodeAsOneOrEmpty) val = val ? '1' : '';
        else if (p.encodeTrueOnly) val = val ? 'true' : '';
        else if (p.optBoolEncode) val = val === undefined ? undefined : Boolean(val);
        else if (p.nullableBool) val = typeof val === 'boolean' ? val : undefined;
        else if (p.boolOrRaw) val = val !== false && val !== undefined ? val : undefined;
        else if (val !== undefined) val = Boolean(val);
      }
      entries[key] = val;
    }
    for (const [extraKey, extraVal] of Object.entries(args)) {
      if (!Object.hasOwn(spec.params || {}, extraKey) && extraVal !== undefined) {
        entries[extraKey] = extraVal;
      }
    }
    return {
      method: 'GET',
      path: `${spec.path}${buildQuery(entries, spec.keepEmptyQuery || [])}`,
      query: entries,
    };
  }

  const payload = spec.passthroughBody ? { ...args } : {};
  for (const [name, p] of Object.entries(spec.params || {})) {
    const srcKey = p.encodeFrom && args[name] === undefined && args[p.encodeFrom] !== undefined ? p.encodeFrom : name;
    let val = args[srcKey];
    if (val === undefined && p.bodyFallback && args[p.bodyFallback] !== undefined) val = args[p.bodyFallback];
    if (val === undefined && p.remoteDefault !== undefined) val = p.remoteDefault;
    if (val === undefined && !spec.passthroughBody && p.default !== undefined) val = p.default;
    if (val !== undefined) {
      payload[name] = (p.coerceBoolInBody && p.type === 'boolean') ? Boolean(val) : val;
    }
  }
  return { method: spec.method, path: spec.path, body: payload };
}
