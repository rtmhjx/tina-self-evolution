// Compile-time schema & error-code consistency validator for cortico-self-evo.
// Uses built-in canonical Cortico + Step 1/2 contracts by default (zero external host paths)
// and optionally merges contracts from a `cortico-diagnostics-*.json` export, custom JSON,
// or user-supplied local World package directories.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getBuiltinContracts } from './builtin-contracts.mjs';
import { estimateTokens } from './reflex-store.mjs';

function walkMjsFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkMjsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

export function extractThrownErrorCodes(targetPath) {
  const codes = new Set();
  if (!targetPath || !existsSync(targetPath)) return codes;
  const files = targetPath.endsWith('.mjs') ? [targetPath] : walkMjsFiles(targetPath);

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:new\s+\w*Error|protocolError|authError|failure|invalid|makeError|worldError)\(\s*(?:capMessage\()?\s*['"`]([A-Z][A-Z0-9_]{3,})/g)) {
      codes.add(m[1]);
    }
    for (const m of text.matchAll(/['"`]\s*([A-Z][A-Z0-9_]{4,})\s*:/g)) {
      if (m[1].includes('_')) codes.add(m[1]);
    }
    for (const m of text.matchAll(/['"`]([A-Z]+_[A-Z0-9_]{3,})['"`]/g)) {
      codes.add(m[1]);
    }
    if (text.includes('TASK_TERMINAL_${')) {
      for (const s of ['CANCELLED', 'DONE', 'FAILED', 'BLOCKED']) codes.add(`TASK_TERMINAL_${s}`);
    }
    if (text.includes('TASK_ALREADY_${')) {
      for (const s of ['DONE', 'FAILED', 'CANCELLED']) codes.add(`TASK_ALREADY_${s}`);
    }
  }
  return codes;
}

function extractBalancedObjectLiteral(source, startBraceIdx) {
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = startBraceIdx; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(startBraceIdx, i + 1);
    }
  }
  return null;
}

function mergeToolSpec(contracts, spec, worldId) {
  if (!spec?.name) return;
  contracts.tools.set(spec.name, spec);
  if (worldId) {
    contracts.toolOwnerWorld.set(spec.name, worldId);
    if (!contracts.errorCodesByWorld[worldId]) {
      contracts.errorCodesByWorld[worldId] = new Set();
    }
  }
}

function mergeDiagnosticsToolSchemas(contracts, parsed) {
  const schemas = Array.isArray(parsed?.toolSchemas) ? parsed.toolSchemas : [];
  for (const ts of schemas) {
    if (!ts?.name) continue;
    const ownerWorld = ts.owner?.id || (ts.owner?.kind === 'persona' ? 'cortico-core' : 'custom');
    mergeToolSpec(contracts, { name: ts.name, parameters: ts.parameters || { type: 'object', properties: {} } }, ownerWorld);
  }
}

function mergeCustomContractsJson(contracts, parsed) {
  const toolList = Array.isArray(parsed?.tools) ? parsed.tools : [];
  for (const ts of toolList) {
    if (!ts?.name) continue;
    mergeToolSpec(contracts, { name: ts.name, parameters: ts.parameters || { type: 'object', properties: {} } }, ts.worldId || 'custom');
  }
  if (parsed?.errorCodesByWorld && typeof parsed.errorCodesByWorld === 'object') {
    for (const [worldId, codes] of Object.entries(parsed.errorCodesByWorld)) {
      if (!contracts.errorCodesByWorld[worldId]) contracts.errorCodesByWorld[worldId] = new Set();
      if (Array.isArray(codes)) {
        for (const c of codes) {
          contracts.errorCodesByWorld[worldId].add(c);
          contracts.allKnownCodes.add(c);
        }
      }
    }
  }
}

function mergeLocalPackageRoot(contracts, pkgRoot) {
  if (!pkgRoot || !existsSync(pkgRoot)) return;
  const describePath = resolve(pkgRoot, 'describe.json');
  const pkgJsonPath = resolve(pkgRoot, 'package.json');
  let worldId = 'custom';
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (pkg?.name) worldId = pkg.name;
    } catch {}
  }
  if (existsSync(describePath)) {
    const parsed = JSON.parse(readFileSync(describePath, 'utf8'));
    if (Array.isArray(parsed?.tools)) {
      for (const t of parsed.tools) mergeToolSpec(contracts, t, worldId);
    }
  }
  const srcDir = resolve(pkgRoot, 'src');
  if (existsSync(srcDir)) {
    const codes = extractThrownErrorCodes(srcDir);
    if (!contracts.errorCodesByWorld[worldId]) contracts.errorCodesByWorld[worldId] = new Set();
    for (const c of codes) {
      contracts.errorCodesByWorld[worldId].add(c);
      contracts.allKnownCodes.add(c);
    }
  }
}

/**
 * Loads tool schemas and thrown error-code contracts.
 * Defaults to self-contained built-in Cortico + Step 1/2 contracts, and optionally
 * merges `diagnosticsPath`, `contractsPath`, and/or local `packageRoots`.
 */
export async function loadGroundTruthContracts(options = {}) {
  const contracts = getBuiltinContracts();
  const sources = ['builtin'];

  if (options.diagnosticsPath) {
    if (!existsSync(options.diagnosticsPath)) {
      throw new Error(`Diagnostics file not found: ${options.diagnosticsPath}`);
    }
    const parsed = JSON.parse(readFileSync(options.diagnosticsPath, 'utf8'));
    mergeDiagnosticsToolSchemas(contracts, parsed);
    sources.push('diagnostics');
  }

  if (options.contractsPath) {
    if (!existsSync(options.contractsPath)) {
      throw new Error(`Contracts file not found: ${options.contractsPath}`);
    }
    const parsed = JSON.parse(readFileSync(options.contractsPath, 'utf8'));
    if (Array.isArray(parsed?.toolSchemas)) {
      mergeDiagnosticsToolSchemas(contracts, parsed);
    } else {
      mergeCustomContractsJson(contracts, parsed);
    }
    sources.push('custom-json');
  }

  const packageRoots = Array.isArray(options.packageRoots)
    ? options.packageRoots
    : options.packageRoots && typeof options.packageRoots === 'object'
      ? Object.values(options.packageRoots)
      : [];
  for (const root of packageRoots) {
    mergeLocalPackageRoot(contracts, root);
    sources.push('package-root');
  }

  const canonicalTools = [...contracts.tools.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, spec]) => ({ name: spec.name, parameters: spec.parameters }));

  contracts.source = sources.join('+');
  contracts.schemaHash = createHash('sha256').update(JSON.stringify(canonicalTools)).digest('hex');
  contracts.summary = {
    toolCount: contracts.tools.size,
    codeCounts: Object.fromEntries(Object.entries(contracts.errorCodesByWorld).map(([k, v]) => [k, v.size])),
    totalKnownCodes: contracts.allKnownCodes.size,
  };

  return contracts;
}

function validateArgsAgainstSchema(args, schema) {
  const errors = [];
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return ['arguments must be an object'];
  }
  const required = schema.required || [];
  for (const req of required) {
    if (!Object.hasOwn(args, req)) errors.push(`missing required field "${req}"`);
  }
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(props, key)) errors.push(`undeclared additional property "${key}"`);
    }
  }
  for (const [key, val] of Object.entries(args)) {
    const p = props[key];
    if (!p) continue;
    if (Array.isArray(p.enum) && typeof val === 'string' && !val.startsWith('<') && val !== '__placeholder__' && val !== '__shorthand__' && val !== '__ellipsis__') {
      if (!p.enum.includes(val)) {
        errors.push(`invalid enum value "${val}" for "${key}" (expected: ${p.enum.join(', ')})`);
      }
    }
    if (p.type === 'array' && Array.isArray(val) && p.items?.type === 'object') {
      for (const item of val) {
        errors.push(...validateArgsAgainstSchema(item, p.items));
      }
    }
  }
  return errors;
}

/**
 * Extracts tool call examples like `peer_report({ "taskId": "<id>", ... })` from text
 * using balanced brace scanning so nested arrays/objects validate accurately.
 */
export function extractToolCallExamples(text) {
  const calls = [];
  const fnRe = /\b([a-z]+_[a-z_]+)\s*\(\s*\{/g;
  for (const m of text.matchAll(fnRe)) {
    const tool = m[1];
    const braceStart = m.index + m[0].length - 1;
    const rawObj = extractBalancedObjectLiteral(text, braceStart);
    if (!rawObj) continue;
    const normalized = rawObj
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*(?=[},:])/g, (whole, pre, k, offset, str) => {
        const after = str.slice(offset + whole.length).trimStart();
        return after.startsWith(':') ? `${pre}"${k}"` : `${pre}"${k}": "__shorthand__"`;
      })
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/:\s*\.\.\./g, ': "__ellipsis__"');
    try {
      const parsed = JSON.parse(normalized);
      calls.push({ tool, args: parsed, raw: `${tool}(${rawObj})` });
    } catch {
      const topKeys = [...rawObj.matchAll(/([{,]\s*)["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:},]/g)].map((km) => km[2]);
      calls.push({ tool, args: Object.fromEntries(topKeys.map((k) => [k, '__placeholder__'])), raw: `${tool}(${rawObj})`, approximate: true });
    }
  }
  return calls;
}

const KNOWN_PHANTOM_CODES = new Set([
  'WORKSPACE_REVISION_CONFLICT',
  'WORKSPACE_EXISTS',
  'INVALID_COMMAND_ARGUMENTS',
  'ID_PAYLOAD_CONFLICT',
  'CONTRACT_NO_TEXT',
  'VERIFY_DRIFT',
  'INVALID_ACTION_OR_ID',
]);

/**
 * Lints a Reflex catalog against loaded ground-truth tool schemas & error codes.
 */
export function lintReflexCatalog(reflexes, contracts) {
  const errors = [];
  const warnings = [];
  const seenIds = new Set();

  for (const r of reflexes) {
    if (!r.id) {
      errors.push({ kind: 'MISSING_REFLEX_ID', message: 'Reflex missing id' });
      continue;
    }
    if (seenIds.has(r.id)) {
      errors.push({ kind: 'DUPLICATE_REFLEX_ID', reflexId: r.id, message: `Duplicate reflex id "${r.id}"` });
    }
    seenIds.add(r.id);

    const toolAllowedCodes = new Set(contracts.errorCodesByWorld[r.worldId] || []);
    for (const tool of r.triggers?.tools || []) {
      const spec = contracts.tools.get(tool);
      if (!spec) {
        errors.push({
          kind: 'UNKNOWN_TOOL',
          reflexId: r.id,
          tool,
          message: `Tool "${tool}" does not exist in ground-truth schemas`,
        });
      } else {
        const ownerWorld = contracts.toolOwnerWorld?.get(tool);
        if (ownerWorld && contracts.errorCodesByWorld[ownerWorld]) {
          for (const c of contracts.errorCodesByWorld[ownerWorld]) toolAllowedCodes.add(c);
        }
      }
    }

    const smellSet = new Set(r.triggers?.badSmells || []);
    const declaredCodes = [
      ...new Set([
        ...(r.triggers?.errorCodes || []),
        ...Object.keys(r.errorRx || {}).filter((k) => !smellSet.has(k)),
      ]),
    ];
    for (const code of declaredCodes) {
      if (toolAllowedCodes.size > 0) {
        if (!toolAllowedCodes.has(code)) {
          errors.push({
            kind: 'PHANTOM_ERROR_CODE',
            reflexId: r.id,
            errorCode: code,
            message: `Error code "${code}" is not thrown by ${r.worldId} / declared tool implementations`,
          });
        }
      } else if (!contracts.allKnownCodes.has(code)) {
        errors.push({
          kind: 'PHANTOM_ERROR_CODE',
          reflexId: r.id,
          errorCode: code,
          message: `Error code "${code}" does not exist in known error contracts`,
        });
      }
    }

    const gateTools = [
      ...(r.triggers?.signalGate?.anyOfTools || []),
      ...(r.triggers?.signalGate?.requireAllowedToolsAny || []),
    ];
    for (const tool of gateTools) {
      if (!contracts.tools.has(tool)) {
        errors.push({
          kind: 'UNKNOWN_GATE_TOOL',
          reflexId: r.id,
          tool,
          message: `signalGate references unknown tool "${tool}"`,
        });
      }
    }

    const allTexts = [r.levels?.L3?.text, r.levels?.L2?.text, r.levels?.L0?.text, r.overlapNote, ...Object.values(r.errorRx || {})]
      .filter(Boolean)
      .join('\n');

    for (const phantom of KNOWN_PHANTOM_CODES) {
      if (new RegExp(`\\b${phantom}\\b`).test(allTexts)) {
        errors.push({
          kind: 'DRIFTED_TEXT_CODE',
          reflexId: r.id,
          errorCode: phantom,
          message: `Reflex text cites phantom/drifted error code "${phantom}"`,
        });
      }
    }

    // Warn on alias drift (oldString instead of at/old on workspace_edit)
    if (/\boldString\b/.test(allTexts) && (r.triggers?.tools || []).includes('workspace_edit')) {
      warnings.push({
        kind: 'DRIFT_ALIAS_PARAM',
        reflexId: r.id,
        param: 'oldString',
        message: 'Reflex text cites alias `oldString`; workspace_edit schema uses `at` and `old`',
      });
    }

    // Check inline tool call examples against exact schema
    for (const call of extractToolCallExamples(allTexts)) {
      const spec = contracts.tools.get(call.tool);
      if (!spec) {
        errors.push({
          kind: 'UNKNOWN_EXAMPLE_TOOL',
          reflexId: r.id,
          tool: call.tool,
          example: call.raw,
          message: `Example call references unknown tool "${call.tool}"`,
        });
        continue;
      }
      for (const err of validateArgsAgainstSchema(call.args, spec.parameters)) {
        errors.push({
          kind: 'INVALID_REFLEX_EXAMPLE',
          reflexId: r.id,
          tool: call.tool,
          example: call.raw,
          message: `${call.raw}: ${err}`,
        });
      }
    }

    const overlapTokens = r.overlapNote ? estimateTokens(r.overlapNote) : 0;
    if ((r.levels?.L3?.tokens ?? 0) + overlapTokens > 280) {
      warnings.push({ kind: 'L3_OVER_BUDGET', reflexId: r.id, tokens: (r.levels.L3.tokens ?? 0) + overlapTokens });
    }
    if ((r.levels?.L2?.tokens ?? 0) + overlapTokens > 70) {
      warnings.push({ kind: 'L2_OVER_BUDGET', reflexId: r.id, tokens: (r.levels.L2.tokens ?? 0) + overlapTokens });
    }
    if (r.stage === 'kit' && (r.levels?.L0?.tokens ?? 0) > 45) {
      warnings.push({ kind: 'L0_OVER_BUDGET', reflexId: r.id, tokens: r.levels.L0.tokens });
    }
  }

  return {
    ok: errors.length === 0,
    source: contracts.source,
    schemaHash: contracts.schemaHash,
    contractsSummary: contracts.summary,
    checkedReflexes: reflexes.length,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
  };
}

/**
 * Helper to lint a catalog JSON file (plus optional extra catalog overlays) against contracts.
 */
export async function lintCatalogFile(catalogPath, contractOptions = {}) {
  const { loadCatalogFiles } = await import('./reflex-store.mjs');
  const contracts = await loadGroundTruthContracts(contractOptions);
  const paths = [catalogPath, ...(contractOptions.extraCatalogPaths || [])].filter(Boolean);
  const catalog = loadCatalogFiles(paths, contracts.schemaHash);
  return {
    catalogPath,
    ...(contractOptions.extraCatalogPaths?.length ? { extraCatalogPaths: contractOptions.extraCatalogPaths } : {}),
    ...lintReflexCatalog(catalog, contracts),
  };
}
