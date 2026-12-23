// Shared cross-platform signal extraction helpers for shadow replay and live Cortico hook.
// Zero external dependencies; pure Node >= 24 ESM.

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

/**
 * Classifies model family, capability tier, wireFormat, and context window.
 *
 * @param {string} [modelName]
 * @param {string} [providerOrEndpointKind]
 */
export function classifyModel(modelName = '', providerOrEndpointKind = '') {
  const raw = String(modelName || 'unknown').trim() || 'unknown';
  const low = raw.toLowerCase();
  const prov = String(providerOrEndpointKind || '').toLowerCase();

  let modelTier = 'strong';
  let contextWindow = 350_000;

  if (/(?:^|[^a-z0-9])(flash|mini|nano|haiku|small|lite|7b|8b|9b)(?:$|[^a-z0-9])/.test(low)) {
    modelTier = 'weak';
    contextWindow = 128_000;
  } else if (/(?:^|[^a-z0-9])(minimax|qwen|medium|sonnet-3|deepseek-v3|deepseek-chat|coder)(?:$|[^a-z0-9])/.test(low)) {
    modelTier = 'medium';
    contextWindow = 200_000;
  } else if (/(opus|pro|gpt-5|gpt-4|o3|o4|reasoner|r1|sonnet-4|ultra|max)/.test(low)) {
    modelTier = 'strong';
    contextWindow = 350_000;
  }

  let wireFormat = 'openai-json';
  if (prov.includes('gemini') || low.includes('gemini')) {
    wireFormat = 'gemini-native';
  } else if (prov.includes('anthropic') || low.includes('claude')) {
    wireFormat = 'anthropic-messages';
  } else if (
    prov.includes('openai-responses')
    || prov.includes('codex')
    || /(?:^|[^a-z0-9])(gpt-|o3|o4)/.test(low)
  ) {
    wireFormat = 'openai-responses';
  }

  return {
    modelFamily: raw,
    modelTier,
    wireFormat,
    contextWindow,
  };
}

/**
 * Determines whether a tool call record failed (explicit failed flag or failure receipt).
 */
const BRACKET_FAILURE_RE = /^[ \t]*\[(?:not found|permission denied|denied|rejected|error|failed|forbidden|blocked)\]/i;
const STRUCTURED_FAILURE_STATUSES = new Set(['failed', 'error', 'denied', 'rejected']);
const WORKSPACE_VERIFY_TOOLS = new Set(['workspace_run', 'workspace_read', 'workspace_edit']);
const CROSS_WORKSPACE_HINT = 'hint: write_file 写入人格目录，而 workspace_* 读写工作区目录；同一文件请统一用 workspace_write/workspace_read/workspace_edit（或统一用 write_file），并重新核对目标路径。';

export function isToolCallFailed(rec) {
  if (!rec) return false;
  if (rec.failed === true) return true;
  if (rec.ok === false) return true;
  if (typeof rec.status === 'string' && STRUCTURED_FAILURE_STATUSES.has(rec.status.trim().toLowerCase())) return true;
  const receipt = String(rec.receipt || '');
  if (!receipt) return false;
  if (receipt.startsWith('[tool failed]')) return true;
  if (BRACKET_FAILURE_RE.test(receipt)) return true;
  if (/^RUN exit=[1-9]\d*/.test(receipt)) return true;
  if (/^\s*\{"ok"\s*:\s*false\b/.test(receipt)) return true;
  return false;
}

/** Detects business/assertion failures embedded in a non-failed tool receipt (tool layer stays false). */
export function isBusinessAssertionFailure(rec) {
  if (!rec || isToolCallFailed(rec)) return false;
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

  const jsonCode = /"errorCode"\s*:\s*"([A-Z][A-Z0-9_]{3,})"/.exec(text)
    || /"code"\s*:\s*"([A-Z][A-Z0-9_]{3,})"/.exec(text);
  if (jsonCode) return jsonCode[1];

  const prefixCode = /\[tool failed\]\s+([A-Z][A-Z0-9_]{3,})\s*:/.exec(text)
    || /^([A-Z][A-Z0-9_]{3,})\s*:/.exec(text.trim());
  if (prefixCode) return prefixCode[1];

  if (failed) {
    if (/WORKSPACE_BINARY_FILE/i.test(text) || /contains NUL bytes/i.test(text)) return 'WORKSPACE_BINARY_FILE';
    if (/WORKSPACE_SYNTAX_ERROR/i.test(text)) return 'WORKSPACE_SYNTAX_ERROR';
    if (/WORKSPACE_NOT_FOUND/i.test(text)) return 'WORKSPACE_NOT_FOUND';
    if (/WORKSPACE_CONFLICT/i.test(text)) return 'WORKSPACE_CONFLICT';
    if (/WORKSPACE_EDIT_INVALID_ANCHOR/i.test(text)) return 'WORKSPACE_EDIT_INVALID_ANCHOR';
  }
  return null;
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
