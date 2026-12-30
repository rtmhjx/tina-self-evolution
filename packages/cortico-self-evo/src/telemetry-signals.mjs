// Shared cross-platform signal extraction helpers for shadow replay and live Cortico hook.
// Zero external dependencies; pure Node >= 24 ESM.

import { createHash } from 'node:crypto';
import { taskIdentity } from './evidence.mjs';

export const RE_DOLLAR_GLUE = /(?:-[A-Za-z]{2,}|\b(?:if|in|for|kill|Test-Path|Set-Location|Get-Item|Copy-Item|Set-Content|Get-FileHash|-not|-ne|-eq|-and|-or))\$[A-Za-z_]/g;
export const RE_PS_CONCAT_SMELL = /(?:(?:Get-Content|Select-String|Get-ChildItem|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Write-Output)\$[A-Za-z_]|"\$[A-Za-z_][A-Za-z0-9_]*:(?!env\b|script\b|global\b|local\b|private\b)[A-Za-z0-9_./-]|(?:pwsh|powershell)(?:\.exe)?\b[^\n]*-Command\s+"[^"]*(?:\$_|\$[A-Za-z_][A-Za-z0-9_]*))/gi;
export const RE_ESCAPED_PERCENT = /\\+%[A-Za-z{]/g;
const RE_SYNTAX_GATE = /(?:\bsyntax\b.*(?:error|fail)|SyntaxError|invalid syntax|syntax check failed|WORKSPACE_SYNTAX_ERROR)/i;
const RE_HEREDOC = /<<[-~]?\s*['"]?[A-Za-z0-9_]+['"]?/;
const RE_MULTILINE_INLINE_EXEC = /(?:^|[;&|\s])(?:node|python3?|perl|ruby|pwsh|powershell)(?:\.exe)?\s+(?:-[ec]|-Command)\s+["'][\s\S]*\n/i;
const RE_MULTILINE_QUOTE_TRAP = /\n[\s\S]*\n[\s\S]*(?:\\["']|["'][^"'\n]*\$\{?[A-Za-z_][A-Za-z0-9_]*\}?[^"'\n]*["'])/;

const SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd']);
const BINARY_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.ico',
  '.mp4', '.mov', '.webm', '.mp3', '.wav', '.ogg', '.flac',
  '.pdf', '.zip', '.tgz', '.gz', '.tar', '.7z', '.sqlite', '.db',
]);
const POSIX_ROOT_WIDE_PATHS = new Set([
  '/', '/mnt', '/home', '/users', '/var', '/usr', '/etc', '/opt',
  '/system', '/library', '/applications', '/volumes',
]);

export const BUILTIN_MEMORY_FILE_TOOLS = Object.freeze([
  'read_file',
  'write_file',
  'edit_file',
  'append_file',
  'delete_file',
  'move_file',
  'list_files',
  'glob_files',
  'grep_files',
  'save_blob',
]);

export const WORKSPACE_FILE_AND_SHELL_TOOLS = Object.freeze([
  'workspace_read',
  'workspace_edit',
  'workspace_write',
  'workspace_search',
  'workspace_run',
  'workspace_job',
]);

const BUILTIN_TOOL_SET = new Set(BUILTIN_MEMORY_FILE_TOOLS);
const WORKSPACE_TOOL_SET = new Set(WORKSPACE_FILE_AND_SHELL_TOOLS);

const POSIX_READ_SEARCH_CMDS = new Set([
  'head', 'tail', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'awk', 'find', 'ls', 'wc', 'nl',
]);
const PS_READ_SEARCH_CMDS = new Set(['get-content', 'select-string', 'get-childitem']);
const WRITE_OR_EXEC_CMDS = new Set([
  'tee', 'mv', 'cp', 'rm', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'ln', 'dd', 'install',
  'git', 'node', 'python', 'python3', 'perl', 'ruby', 'npm', 'npx', 'pnpm', 'yarn', 'bun',
  'cargo', 'go', 'pytest', 'make', 'cmake', 'docker', 'podman', 'systemctl', 'service',
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'bash', 'sh', 'zsh', 'pwsh', 'powershell',
  'set-content', 'out-file', 'add-content', 'remove-item', 'move-item', 'copy-item', 'new-item',
  'invoke-webrequest', 'invoke-restmethod', 'start-process',
]);

/**
 * Strips trailing `:line-range` or `#symbol` suffixes from a path while preserving
 * Windows drive prefixes such as `C:\` or `D:/`.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function stripPathSuffix(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const hashIdx = s.indexOf('#');
  const noHash = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
  return noHash.replace(/:(?:-?\d+(?:-\d*)?)$/, '');
}

function isRootWidePath(rawPath) {
  const s = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!s) return false;
  const norm = s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s;
  const low = norm.toLowerCase();
  if (POSIX_ROOT_WIDE_PATHS.has(low)) return true;
  if (/^[a-z]:$/.test(low)) return true;
  if (/^[a-z]:\/(?:users|windows|program files(?:\s*\(x86\))?)$/.test(low)) return true;
  return false;
}

// A model identifier is an opaque routing key. Capabilities and protocol
// are properties supplied by the caller, never inferred from the name.
export function classifyModel(modelName = '', endpointKind = '') {
  const known = ['openai-json', 'openai-responses', 'anthropic-messages', 'gemini-native'];
  return {
    modelFamily: String(modelName || '').trim() || 'unknown',
    modelTier: 'unknown',
    wireFormat: endpointKind === 'openai-responses-compat' ? 'openai-responses'
      : known.includes(endpointKind) ? endpointKind : 'unknown',
    contextWindow: null,
  };
}

// The first line belongs to the tool. Localized prose, attachment handles,
// command output and nested bridge output are not independent attestations.
function packet(receipt) {
  if (receipt && typeof receipt === 'object') return receipt;
  const first = String(receipt ?? '').split('\n', 1)[0].trim();
  if (!first.startsWith('{') || first.length > 1_048_576) return {};
  try { return JSON.parse(first); } catch { return {}; }
}

const desktop = new Set(['cua_status', 'cua_act', 'cua_qq_send_sticker', 'cua_locate_text', 'cua_observe_change']);
const pet = new Set(['open_settings', 'screenshot', 'zoom', 'click', 'move', 'drag', 'mouse_down',
  'mouse_up', 'scroll', 'type', 'key', 'windows', 'focus', 'wait'].map(suffix => `pet_cua_${suffix}`));
const mobile = new Set(['phone_say', 'coodock_use', 'milkcoo_app_device_request', 'milkcoo_app_device_result']);
const lookups = new Set(['devices', 'help', 'status', 'device_result', 'screen', 'camera', 'room_read',
  'room_sticker_read', 'stickers']);
const bridges = new Set(['world_hot_change', 'world_operator']);
const blocked = new Set(['rejected', 'needs_permission', 'unavailable']);
const negative = new Set([...blocked, 'failed']);
const waiting = new Set(['accepted', 'running', 'queued', 'claimed']);
const pendingOutcomes = new Set(['pending', 'queued_for_phone', 'queued', 'speaking']);

export function deviceSurface(tool) {
  if (mobile.has(tool)) return 'mobile';
  if (pet.has(tool)) return 'pet';
  if (desktop.has(tool)) return 'desktop';
  return null;
}

/** A device or job envelope can report uncertainty even when delivery failed. */
export function receiptState(row, failed = false) {
  const value = row?.outcome ?? row?.state;
  const phase = row?.phase;
  if (blocked.has(value)) return value;
  if (phase === 'blocked') return 'rejected';
  if (phase === 'unknown' || value === 'unknown') return 'unknown';
  if (phase === 'planned' && value === 'pending') return 'planned';
  if (failed || row?.ok === false || value === 'failed' || phase === 'failed') return 'failed';
  if (phase === 'planned' || row?.dryRun === true || row?.doneReason === 'action_planned') return 'planned';
  if (phase === 'completed' && value === 'succeeded') return row.kind === 'observation' ? 'observed' : 'succeeded';
  return waiting.has(phase) || pendingOutcomes.has(value) ? 'pending' : 'unknown';
}

function operationKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Stable across a queued request, an early receipt and an effect delivered after restart. */
export function mobileOperation(data) {
  const parts = [data.world_id, data.device_id, data.operation_id, data.path];
  if (data.world_id === 'milkcoo-app' && parts.every(s => typeof s === 'string' && s.length)) {
    return operationKey('native', ...parts);
  }
}

// A Link chat line can be seen in the document without the user having read it.
// Keep these receipts out of CooDock's native effect / retry ledger.
function linkChat(data, failed, callId) {
  if (failed) return 'failed';
  if (data.world_id !== 'coolink-app' || data.action !== 'phone_say'
      || typeof data.operation_id !== 'string' || !data.operation_id.trim()
      || (callId !== undefined && callId !== data.operation_id)) return 'unknown';
  if (data.ok === false || data.outcome === 'failed' || data.phase === 'failed') return 'failed';
  if (data.phase === 'completed' && data.outcome === 'succeeded' && data.evidence === 'chat_dom') return 'observed';
  if (data.phase === 'accepted' && data.outcome === 'pending' && data.evidence === 'world_only') return 'pending';
  return 'unknown';
}

function deviceFact(tool, args, data, failed, callId) {
  if (bridges.has(tool)) {
    // Only a matching, one-hop envelope can speak for the requested device.
    if (!['call', 'exec'].includes(args?.action) || typeof args?.id !== 'string' || !args.id
        || data.worldId !== args.id || data.tool !== args.tool) return null;
    tool = args.tool;
    args = args.args;
  }
  const surface = deviceSurface(tool);
  if (!surface) return null;
  if (tool === 'phone_say') return { surface, result: linkChat(data, failed, callId) };
  const result = receiptState(data, failed);
  if (surface !== 'mobile') {
    return { surface, result: result === 'succeeded' ? 'unknown' : result };
  }
  if (data.frame_origin === 'shared' || lookups.has(args?.action) || tool === 'milkcoo_app_device_result') {
    return { surface, result: failed || data.ok === false ? result : 'observed' };
  }
  const operation = mobileOperation(data);
  const capture = data.path === '/native/capture' || args?.action === 'capture';
  return { surface, result: capture && result === 'succeeded' ? 'observed' : result, operation };
}

const RUN_FAILURE = /^RUN (?:blocked\b|(?:session=\S+ )?exit=(?!0\b)|steps \d+\/\d+ ok, [1-9]\d* failed\b)/;
const RUN_BACKGROUND = /^RUN bg id=(\S+) pid=/;

function fileError(name, text, args) {
  if (['read_file', 'list_files'].includes(name) && text === `[not found] ${args?.path ?? ''}`) return true;
  const verb = /^(edit|write|append|move|delete|list|grep|glob)_files?$/.exec(name)?.[1];
  return Boolean(verb && text.startsWith(`[${verb} failed]`));
}

/**
 * Reduce a tool's own receipt to an observation suitable for the Bot journal.
 * Operation hashes use the same ordered identifiers as native events.
 * A transport return never proves that a task was completed.
 * @param {string} name
 * @param {string} text
 * @param {boolean} [failed]
 * @param {Record<string, unknown>} [args]
 * @param {string} [callId]
 */
export function interpretReceipt(name, text, failed = false, args = {}, callId) {
  if (deviceSurface(name) || bridges.has(name)) {
    const data = packet(text);
    const device = deviceFact(name, args, data, failed, callId);
    if (device) return device;
    const state = receiptState(data, failed);
    return { surface: 'tool', result: state === 'succeeded' ? 'returned' : state };
  }
  const surface = name.startsWith('workspace_') ? 'workspace'
    : name.startsWith('mem_') || name === 'self_memory_patch' ? 'memory'
      : name.startsWith('peer_') ? 'peer' : 'tool';
  const row = surface === 'memory' || surface === 'peer' ? packet(text) : {};
  if (failed || row.ok === false || (name !== 'read_file' && text.startsWith('[tool failed]'))
      || fileError(name, text, args)) return { surface, result: 'failed' };
  if (name === 'workspace_run') {
    const head = text.split('\n', 1)[0];
    const job = RUN_BACKGROUND.exec(head);
    if (job) return { surface, result: 'pending', operation: operationKey('workspace.job', job[1]) };
    return { surface, result: RUN_FAILURE.test(head) ? 'failed' : head ? 'returned' : 'unknown' };
  }
  if (surface === 'peer' && row.phase === 'accepted') return { surface, result: 'pending' };
  return { surface, result: text.trim() ? 'returned' : 'unknown' };
}

export function deviceResult(rec) {
  if (!deviceSurface(rec?.tool) && !bridges.has(rec?.tool)) return null;
  return deviceFact(rec.tool, rec.args, packet(rec.receipt), transportFailed(rec), rec.callId)?.result ?? null;
}

const BRACKET_FAILURE_RE = /^[ \t]*\[(?:not found|permission denied|denied|rejected|error|failed|forbidden|blocked)\]/i;
const STRUCTURED_FAILURE_STATUSES = new Set(['failed', 'error', 'denied', 'rejected']);
const WORKSPACE_VERIFY_TOOLS = new Set(['workspace_run', 'workspace_read', 'workspace_edit']);
const CROSS_WORKSPACE_HINT = 'The write and verification used different file roots. Matching names alone cannot verify the write.';

export function transportFailed(rec) {
  return Boolean(rec?.failed === true || rec?.ok === false ||
    (typeof rec?.status === 'string' && STRUCTURED_FAILURE_STATUSES.has(rec.status.trim().toLowerCase())));
}

export function isToolCallFailed(rec) {
  if (!rec) return false;
  const device = deviceResult(rec);
  if (device !== null) return negative.has(device);
  const receipt = String(rec.receipt || '');
  const row = packet(rec.receipt);
  if (bridges.has(rec.tool) && (row.phase != null || row.outcome != null)) {
    return negative.has(receiptState(row, transportFailed(rec)));
  }
  if (transportFailed(rec)) return true;
  if (!receipt) return false;
  if (rec.tool === 'read_file' && rec.args?.path) return fileError(rec.tool, receipt, rec.args);
  if (fileError(rec.tool, receipt, rec.args)) return true;
  if (receipt.startsWith('[tool failed]') || BRACKET_FAILURE_RE.test(receipt)) return true;
  if ((!rec.tool || rec.tool === 'workspace_run') && RUN_FAILURE.test(receipt)) return true;
  return row.ok === false || row.failed === true || STRUCTURED_FAILURE_STATUSES.has(row.status);
}

/** Detects business/assertion failures embedded in a non-failed tool receipt (tool layer stays false). */
export function isBusinessAssertionFailure(rec) {
  if (!rec || isToolCallFailed(rec) || deviceResult(rec) !== null) return false;
  if (bridges.has(rec.tool) && packet(rec.receipt).phase != null) return false;
  const receipt = String(rec.receipt || '');
  if (!receipt) return false;
  if (/^\s*FAIL\b/m.test(receipt)) return true;
  if (/\bAssertionError\b/.test(receipt)) return true;
  if (/(?<![A-Za-z0-9_$])ok\s*=\s*false\b/i.test(receipt)) return true;
  if (/"ok"\s*:\s*false\b/.test(receipt)) return true;
  return false;
}
export const isAssertionFailure = isBusinessAssertionFailure;

function _pathBasename(value) {
  const raw = String(value || '').replace(/\\/g, '/');
  const idx = raw.lastIndexOf('/');
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

function _verifyTargetsWritePath(writeRec, verifyRec) {
  const writePath = String(writeRec?.args?.path || '');
  const args = verifyRec?.args || {};
  const targets = Array.isArray(args.paths) ? args.paths : (args.path ? [args.path] : []);
  if (!writePath || targets.length === 0) return Boolean(writePath);
  const base = _pathBasename(writePath);
  return targets.some((p) => String(p) === writePath || _pathBasename(p) === base);
}

function _classifyCrossWorkspaceVerify(writeRec, verifyRec) {
  if (!verifyRec || !WORKSPACE_VERIFY_TOOLS.has(verifyRec.tool)) return null;
  if (isToolCallFailed(verifyRec)) return 'verify_failed';
  if (isBusinessAssertionFailure(verifyRec)) return 'assertion_failed';
  if (verifyRec.tool === 'workspace_run') return null;
  if (!_verifyTargetsWritePath(writeRec, verifyRec)) return null;
  const content = String(writeRec?.args?.content ?? writeRec?.args?.text ?? '');
  const fingerprints = [...new Set(content.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length >= 6))].slice(0, 12);
  const tokens = [...new Set(content.match(/[A-Za-z_][A-Za-z0-9_]{5,}/g) || [])]
    .filter((token) => (token.length >= 8 && /[0-9_]/.test(token)) || token.length >= 12)
    .slice(0, 12);
  const receipt = String(verifyRec.receipt || '');
  const hasWrittenContent = (fingerprints.length > 0 && fingerprints.some((line) => receipt.includes(line)))
    || tokens.some((token) => receipt.includes(token));
  if (verifyRec.tool === 'workspace_edit' && /WORKSPACE_CONFLICT|changed since|re-read/i.test(receipt)) return 'verify_failed';
  if (fingerprints.length > 0 && !hasWrittenContent) return 'verify_unchanged';
  return null;
}

/** Detects write_file (persona dir) immediately followed by workspace_* verify failure/unchanged mismatch. */
export function detectCrossWorkspaceWriteMismatches(records) {
  const list = Array.isArray(records) ? records : [];
  const events = [];
  for (let i = 0; i < list.length - 1; i++) {
    const writeRec = list[i];
    const verifyRec = list[i + 1];
    if (!writeRec || writeRec.tool !== 'write_file') continue;
    if (taskIdentity(writeRec) !== taskIdentity(verifyRec) || writeRec.model !== verifyRec?.model
        || writeRec.stream !== verifyRec?.stream || writeRec.run !== verifyRec?.run) continue;
    const reason = _classifyCrossWorkspaceVerify(writeRec, verifyRec);
    if (!reason) continue;
    events.push({
      signal: 'cross_workspace_write_mismatch',
      writeTool: 'write_file',
      verifyTool: verifyRec.tool,
      reason,
      verifyFailed: isToolCallFailed(verifyRec),
      assertionFailed: isBusinessAssertionFailure(verifyRec),
      hint: CROSS_WORKSPACE_HINT,
    });
  }
  return {
    detected: events.length > 0,
    count: events.length,
    signal: events.length > 0 ? 'cross_workspace_write_mismatch' : null,
    hint: events.length > 0 ? CROSS_WORKSPACE_HINT : '',
    events,
  };
}
export const detectCrossWorkspaceWriteMismatch = detectCrossWorkspaceWriteMismatches;

/**
 * Returns true if a tool receipt indicates execution was backgrounded.
 */
export function isBackgroundReceipt(receipt) {
  const text = String(receipt || '');
  if (!text) return false;
  return /^(?:RUN|SEARCH)\s+bg\s+id=/im.test(text)
    || /\bbg\s+id=[A-Za-z0-9._-]+/i.test(text)
    || /\b(?:automatically backgrounded|moved to background)\b/i.test(text);
}

/**
 * Maps tool receipts to canonical error codes.
 */
export function extractToolErrorCode(receipt, failed = false) {
  const text = String(receipt || '');
  if (!text) return null;

  const row = packet(receipt);
  const code = row.errorCode ?? row.code ?? (row.ok === false ? row.error : undefined);
  if ((failed || row.ok === false || row.failed === true) && typeof code === 'string' && /^[A-Z][A-Z0-9_]{3,}$/.test(code)) return code;
  const prefix = /^(?:\[tool failed\]\s+)?([A-Z][A-Z0-9_]{3,})(?:\s*:|\s*$)/.exec(text.trim());
  if (prefix && (failed || text.startsWith('[tool failed]'))) return prefix[1];
  if (failed && /contains NUL bytes/i.test(text)) return 'WORKSPACE_BINARY_FILE';
  return null;
}

export function verifiedRetry(rec) {
  if (!rec?.tool || isToolCallFailed(rec) || isBusinessAssertionFailure(rec)
      || deviceSurface(rec.tool) || /^(?:peer_|mem_|end_turn$)/.test(rec.tool)) return false;
  if (bridges.has(rec.tool) && deviceSurface(rec.args?.tool)) return false;
  const text = String(rec.receipt || '');
  const row = packet(rec.receipt);
  if (bridges.has(rec.tool) && ((row.tool && row.tool !== rec.args?.tool)
      || (row.worldId && row.worldId !== rec.args?.id))) return false;
  if (row.dryRun || row.pending || row.queued || row.status && !['ok', 'completed', 'succeeded'].includes(row.status)) return false;
  if (row.phase != null || row.outcome != null) return row.phase === 'completed' && row.outcome === 'succeeded';
  if (row.ok === true) return true;
  return rec.tool === 'workspace_run' && /^RUN (?:session=\S+ )?exit=0\b/.test(text);
}

function extractScriptStrings(tool, args) {
  if (!args || typeof args !== 'object') return [];
  const out = [];
  if (tool === 'workspace_run') {
    if (typeof args.script === 'string') out.push(args.script);
    if (Array.isArray(args.steps)) {
      for (const st of args.steps) {
        if (!st || typeof st !== 'object') continue;
        if (typeof st.script === 'string') out.push(st.script);
        else if (typeof st.command === 'string') {
          const joinedArgs = Array.isArray(st.args) ? ` ${st.args.join(' ')}` : '';
          out.push(`${st.command}${joinedArgs}`);
        }
      }
    }
  } else if (tool === 'workspace_write' || tool === 'write_file') {
    const content = typeof args.text === 'string' ? args.text : typeof args.content === 'string' ? args.content : null;
    if (content !== null) out.push(content);
  } else if (tool === 'workspace_edit' && Array.isArray(args.edits)) {
    for (const ed of args.edits) {
      if (ed && typeof ed.new === 'string') out.push(ed.new);
    }
  } else if (tool === 'edit_file' && typeof args.new_string === 'string') {
    out.push(args.new_string);
  }
  return out;
}

function hasScriptExt(pathStr) {
  const s = stripPathSuffix(pathStr).toLowerCase();
  for (const ext of SCRIPT_EXTS) {
    if (s.endsWith(ext)) return true;
  }
  return false;
}

function hasBinaryExt(pathStr) {
  const s = stripPathSuffix(pathStr).toLowerCase();
  for (const ext of BINARY_EXTS) {
    if (s.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Strips quoted string literals and harmless stderr/null redirects so command/operator
 * inspection does not confuse pattern text (e.g. `grep "a > b"`) with shell redirection.
 */
function stripQuotesAndHarmlessRedirects(script) {
  return String(script || '')
    .replace(/'[^']*'/g, ' __Q__ ')
    .replace(/"(?:[^"\\]|\\.)*"/g, ' __Q__ ')
    .replace(/(?:\b[12]\s*)?>>?\s*\/dev\/null\b/gi, ' ')
    .replace(/\b2>&1\b|\b1>&2\b/g, ' ')
    .replace(/\$null\b/gi, ' ');
}

/**
 * Cross-platform Shell Gravity detector: identifies `workspace_run` calls performing pure
 * file read, search, or directory listing via POSIX commands (`head`, `sed`, `grep`, `rg`,
 * `cat`, `awk`, `find`, `ls`) or PowerShell cmdlets (`Get-Content`, `Select-String`, `Get-ChildItem`)
 * instead of structured `workspace_read` / `workspace_search`.
 *
 * @param {string} tool
 * @param {object} [args]
 * @returns {{ isShellGravity: boolean, commands: string[], platform: 'posix' | 'powershell' | null, category: 'read' | 'search' | 'list' | null }}
 */
export function detectShellGravity(tool, args) {
  const none = { isShellGravity: false, commands: [], platform: null, category: null };
  if (tool !== 'workspace_run' || !args || typeof args !== 'object') return none;

  const scripts = extractScriptStrings(tool, args);
  if (scripts.length === 0) return none;

  const matchedCommands = [];
  let sawPowershell = false;
  let sawSearch = false;
  let sawRead = false;
  let sawList = false;

  for (const rawScript of scripts) {
    const trimmed = rawScript.trim();
    if (!trimmed) continue;
    // Direct heredoc or multiline inline code is execution, not pure read/search
    if (RE_HEREDOC.test(trimmed)) return none;

    const unquoted = stripQuotesAndHarmlessRedirects(trimmed);
    // Reject output redirection (`>`, `>>`, `*>`), heredoc (`<<`), or in-place mutation flags
    if (/<<|>>|>/.test(unquoted)) return none;
    if (/\bsed\b[^;|&]*\s-(?:[A-Za-z]*i\b|-in-place\b)/.test(unquoted)) return none;
    if (/\bfind\b[^;|&]*\s-(?:delete|exec|execdir|ok|okdir)\b/.test(unquoted)) return none;

    const segments = unquoted.split(/(?:&&|\|\||[|;\r\n])+/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      // Skip pure env-var assignments or bare directory change `cd` / `Set-Location`
      const tokens = seg.split(/\s+/).filter(Boolean);
      let idx = 0;
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
      if (idx >= tokens.length) continue;

      const rawCmd = tokens[idx].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
      const lowCmd = rawCmd.toLowerCase();

      if (WRITE_OR_EXEC_CMDS.has(lowCmd)) return none;
      if (lowCmd === 'set-location' || lowCmd === 'push-location' || lowCmd === 'pop-location') {
        sawPowershell = true;
        continue;
      }
      if (lowCmd === 'cd' || lowCmd === 'pwd' || lowCmd === 'pushd' || lowCmd === 'popd' || lowCmd === 'true') {
        continue;
      }

      if (PS_READ_SEARCH_CMDS.has(lowCmd)) {
        sawPowershell = true;
        matchedCommands.push(rawCmd);
        if (lowCmd === 'select-string') sawSearch = true;
        else if (lowCmd === 'get-childitem') sawList = true;
        else sawRead = true;
        continue;
      }

      if (POSIX_READ_SEARCH_CMDS.has(lowCmd)) {
        matchedCommands.push(lowCmd);
        if (lowCmd === 'grep' || lowCmd === 'egrep' || lowCmd === 'fgrep' || lowCmd === 'rg' || lowCmd === 'find') {
          sawSearch = true;
        } else if (lowCmd === 'ls') {
          sawList = true;
        } else {
          sawRead = true;
        }
        continue;
      }

      // Allow benign pipeline formatters/filters only when paired with a read/search command
      if (['sort', 'uniq', 'cut', 'tr', 'xargs', 'echo', 'select-object', 'format-table', 'measure-object'].includes(lowCmd)) {
        continue;
      }

      // Unknown or arbitrary script command -> conservative non-gravity
      return none;
    }
  }

  if (matchedCommands.length === 0) return none;
  const uniqueCmds = [...new Set(matchedCommands)];
  const category = sawSearch ? 'search' : sawRead ? 'read' : sawList ? 'list' : 'read';
  return {
    isShellGravity: true,
    commands: uniqueCmds,
    platform: sawPowershell ? 'powershell' : 'posix',
    category,
  };
}

/**
 * Detects whether Cortico built-in file/memory tools (`read_file`, `grep_files`, etc.)
 * and `workspace_*` tools are simultaneously mounted, creating tool-surface overlap.
 *
 * @param {Iterable<string> | null | undefined} tools
 */
export function detectToolSurfaceOverlap(tools) {
  const builtinFileTools = [];
  const workspaceTools = [];
  let hasWorkspaceRead = false;
  let hasWorkspaceSearch = false;

  if (tools) {
    for (const raw of tools) {
      const name = typeof raw === 'string' ? raw : raw?.name;
      if (!name) continue;
      if (BUILTIN_TOOL_SET.has(name)) builtinFileTools.push(name);
      if (WORKSPACE_TOOL_SET.has(name)) {
        workspaceTools.push(name);
        if (name === 'workspace_read') hasWorkspaceRead = true;
        if (name === 'workspace_search') hasWorkspaceSearch = true;
      }
    }
  }

  const uniqBuiltin = [...new Set(builtinFileTools)];
  const uniqWorkspace = [...new Set(workspaceTools)];
  return {
    overlap: uniqBuiltin.length > 0 && uniqWorkspace.length > 0,
    builtinFileTools: uniqBuiltin,
    workspaceTools: uniqWorkspace,
    hasWorkspaceReadOrSearch: hasWorkspaceRead || hasWorkspaceSearch,
  };
}

/**
 * Extracts purely pre-flight signals from a tool call's name and arguments (never inspects receipt).
 *
 * @param {string} tool
 * @param {object} [args]
 * @returns {string[]}
 */
export function extractPreFlightSignals(tool, args) {
  const signals = new Set();
  if (!tool) return [];

  if (
    tool === 'workspace_run'
    || ((tool === 'workspace_write' || tool === 'workspace_edit' || tool === 'write_file' || tool === 'edit_file')
      && (hasScriptExt(args?.path) || extractScriptStrings(tool, args).some((t) => t.trimStart().startsWith('#!'))))
  ) {
    for (const s of extractScriptStrings(tool, args)) {
      RE_DOLLAR_GLUE.lastIndex = 0;
      RE_ESCAPED_PERCENT.lastIndex = 0;
      RE_PS_CONCAT_SMELL.lastIndex = 0;
      if (RE_DOLLAR_GLUE.test(s)) signals.add('wire_dollar_glue');
      if (RE_ESCAPED_PERCENT.test(s) && /["'][^"']*\\+%[A-Za-z{]/.test(s)) {
        signals.add('wire_escaped_percent');
      }
      if (RE_PS_CONCAT_SMELL.test(s)) signals.add('wire_ps_concat');
      if (
        tool === 'workspace_run'
        && (RE_HEREDOC.test(s) || RE_MULTILINE_INLINE_EXEC.test(s) || RE_MULTILINE_QUOTE_TRAP.test(s))
      ) {
        signals.add('wire_heredoc_or_quote_risk');
      }
    }
  }

  if (tool === 'workspace_run') {
    if (Number.isFinite(Number(args?.wait)) && Number(args.wait) >= 20) {
      signals.add('long_wait');
    }
    if (detectShellGravity(tool, args).isShellGravity) {
      signals.add('shell_gravity_read');
    }
  }

  return [...signals];
}

/**
 * Extracts wire-fidelity, tooling-discipline, and cross-tool collision smells from a tool call.
 */
export function extractBadSmells(tool, args, receipt = '', failed = false) {
  const smells = new Set();
  const rcpt = String(receipt || '');

  if (
    tool === 'workspace_run'
    || ((tool === 'workspace_write' || tool === 'workspace_edit' || tool === 'write_file' || tool === 'edit_file')
      && (hasScriptExt(args?.path) || extractScriptStrings(tool, args).some((t) => t.trimStart().startsWith('#!'))))
  ) {
    for (const s of extractScriptStrings(tool, args)) {
      RE_DOLLAR_GLUE.lastIndex = 0;
      RE_ESCAPED_PERCENT.lastIndex = 0;
      RE_PS_CONCAT_SMELL.lastIndex = 0;
      if (RE_DOLLAR_GLUE.test(s)) smells.add('dollar_glue');
      if (RE_ESCAPED_PERCENT.test(s) && (failed || /["'][^"']*\\+%[A-Za-z{]/.test(s))) {
        smells.add('escaped_percent');
      }
      if (RE_PS_CONCAT_SMELL.test(s)) {
        // Test-Path$var already emits dollar_glue; emit ps_concat_smell for distinct PS concat/scope traps
        if (!RE_DOLLAR_GLUE.test(s) || /"\$[A-Za-z_][A-Za-z0-9_]*:|powershell|pwsh/i.test(s)) {
          smells.add('ps_concat_smell');
        }
      }
    }
  }

  if ((tool === 'workspace_write' || tool === 'workspace_edit') && RE_SYNTAX_GATE.test(rcpt)) {
    smells.add('syntax_error');
  } else if (tool === 'workspace_run' && failed && /SyntaxError|syntax error|unexpected token|unexpected EOF/i.test(rcpt)) {
    smells.add('syntax_error');
  }

  if (tool === 'workspace_job' && args?.action === 'tail' && /\(running,.*0B\)/.test(rcpt)) {
    smells.add('empty_tail_0b');
  }

  if (tool === 'workspace_search' || tool === 'grep_files') {
    const rawPath = String(args?.path || '').trim();
    if (isRootWidePath(rawPath) || /^SEARCH bg id=/.test(rcpt)) {
      smells.add('root_wide_search');
    }
  }

  if (tool === 'workspace_read' || tool === 'read_file') {
    const paths = Array.isArray(args?.paths) ? args.paths : (typeof args?.path === 'string' ? [args.path] : []);
    if (rcpt.includes('WORKSPACE_BINARY_FILE') || paths.some(hasBinaryExt)) {
      smells.add('binary_read_attempt');
    }
  }

  if (args && typeof args === 'object') {
    if (tool === 'workspace_read' && typeof args.path === 'string' && !Array.isArray(args.paths)) {
      smells.add('tool_param_collision');
    } else if (tool === 'workspace_write' && typeof args.content === 'string' && typeof args.text !== 'string') {
      smells.add('tool_param_collision');
    } else if ((tool === 'read_file' || tool === 'write_file' || tool === 'edit_file') && (Array.isArray(args.paths) || Array.isArray(args.edits) || typeof args.text === 'string')) {
      smells.add('tool_param_collision');
    } else if (tool === 'workspace_edit' && failed && rcpt.includes('WORKSPACE_EDIT_INVALID_ANCHOR')) {
      smells.add('tool_param_collision');
    }
  }

  if ((tool === 'workspace_edit' || tool === 'edit_file') && failed) {
    smells.add('repeated_edit_fail');
  }

  return [...smells];
}

/**
 * Extracts normalized file/directory paths from tool arguments across workspace_* and built-in tools.
 */
export function extractTargetPaths(tool, args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  const pushClean = (val) => {
    if (typeof val === 'string') {
      const cleaned = stripPathSuffix(val);
      if (cleaned) paths.push(cleaned);
    }
  };
  if (tool === 'workspace_read' && Array.isArray(args.paths)) {
    for (const p of args.paths) pushClean(p);
  } else {
    pushClean(args.path);
    pushClean(args.cwd);
    pushClean(args.dir);
    pushClean(args.from);
    pushClean(args.to);
    pushClean(args.target_directory);
  }
  return [...new Set(paths)];
}

/**
 * Computes canonical call signature for duplicate-call detection.
 */
export function callSignature(tool, args) {
  try {
    return `${tool}::${JSON.stringify(args ?? null)}`;
  } catch {
    return `${tool}::${String(args)}`;
  }
}
