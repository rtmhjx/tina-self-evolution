// Built-in canonical tool schemas and thrown error-code registries for
// standard Cortico built-in tools + Step 1/2 Self-Evolution packages:
//   - cortico-world-self-evolution (workspace_read/edit/write/search/run/job)
//   - cortico-world-peer-stream (peer_report)
//   - cortico-world-hot-change (world_hot_change; legacy alias: world_operator)
//   - Cortico built-in persona/core tools (read_file/write_file/edit_file/...)
// Zero external paths or private dependencies.

import { createHash } from 'node:crypto';

export const RESIDENT_PROTECTED_WORLDS = Object.freeze([
  'workspace-edit',
  'workspace-shell',
  'delegation-peer',
  'world-operator',
  'ops-verification',
  'cortico-core',
]);

export const BUILTIN_TOOL_OWNERS = Object.freeze({
  workspace_read: 'workspace-edit',
  workspace_edit: 'workspace-edit',
  workspace_write: 'workspace-edit',
  workspace_search: 'workspace-shell',
  workspace_run: 'workspace-shell',
  workspace_job: 'workspace-shell',
  peer_report: 'delegation-peer',
  world_operator: 'world-operator',
  world_hot_change: 'hot-change',
  read_file: 'cortico-core',
  write_file: 'cortico-core',
  edit_file: 'cortico-core',
  append_file: 'cortico-core',
  delete_file: 'cortico-core',
  move_file: 'cortico-core',
  list_files: 'cortico-core',
  glob_files: 'cortico-core',
  grep_files: 'cortico-core',
  save_blob: 'cortico-core',
  console_send: 'cortico-core',
  web_search: 'cortico-core',
  end_turn: 'cortico-core',
});

export const BUILTIN_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'workspace_read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['paths'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1 } },
        budget: { type: 'integer', minimum: 1, maximum: 40960 },
      },
    },
  },
  {
    name: 'workspace_edit',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', minLength: 1 },
        version: { type: 'string', minLength: 1 },
        edits: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['new'],
            properties: {
              at: { type: 'string', minLength: 1 },
              old: { type: 'string', minLength: 1 },
              new: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'workspace_write',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'text'],
      properties: {
        path: { type: 'string', minLength: 1 },
        text: { type: 'string' },
        append: { type: 'boolean' },
        exec: { type: 'boolean' },
      },
    },
  },
  {
    name: 'workspace_search',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pattern: { type: 'string', minLength: 1 },
        path: { type: 'string', minLength: 1 },
        glob: { type: 'string', minLength: 1 },
        literal: { type: 'boolean' },
        context: { type: 'integer', minimum: 0, maximum: 10 },
        max: { type: 'integer', minimum: 1, maximum: 500 },
        filesOnly: { type: 'boolean' },
        all: { type: 'boolean' },
      },
    },
  },
  {
    name: 'workspace_run',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        script: { type: 'string', minLength: 1 },
        stdin: { type: 'string' },
        session: { type: 'string', minLength: 1 },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: { type: 'string', minLength: 1 },
              script: { type: 'string', minLength: 1 },
              command: { type: 'string', minLength: 1 },
              args: { type: 'array', items: { type: 'string' } },
              stdin: { type: 'string' },
            },
          },
        },
        cwd: { type: 'string', minLength: 1 },
        env: { type: 'object', additionalProperties: { type: 'string' } },
        wait: { type: 'integer', minimum: 0, maximum: 600 },
        timeout: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'workspace_job',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['wait', 'tail', 'cancel', 'list', 'input'] },
        id: { type: 'string', minLength: 1 },
        input: { type: 'string' },
        wait: { type: 'integer', minimum: 0, maximum: 600 },
        until: { type: 'string', minLength: 1, maxLength: 256 },
        lines: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'peer_report',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'status', 'summary'],
      properties: {
        taskId: { type: 'string', pattern: '^[A-Za-z0-9._-]{3,80}$' },
        status: { type: 'string', enum: ['progress', 'need_decision', 'done', 'blocked', 'failed'] },
        assignmentRev: { type: 'integer', minimum: 1 },
        epoch: { type: 'integer', minimum: 0 },
        hop: { type: 'integer', minimum: 1 },
        reportSeq: { type: 'integer', minimum: 1 },
        summary: { type: 'string', minLength: 1, maxLength: 16000 },
        artifacts: { type: 'array', maxItems: 64, items: { type: 'string', minLength: 1, maxLength: 1024 } },
        nextSuggestedAction: { type: 'string', maxLength: 2000 },
        awaitingAsync: { type: 'boolean' },
      },
    },
  },
  {
    name: 'world_operator',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['catalog', 'mount', 'call', 'exec', 'unmount', 'status'] },
        id: { type: 'string', minLength: 1, maxLength: 120 },
        tool: { type: 'string', minLength: 1, maxLength: 120 },
        args: { type: 'object' },
        ttlMs: { type: 'integer', minimum: 1 },
        force: { type: 'boolean' },
        config: { type: 'object' },
      },
    },
  },
  {
    name: 'world_hot_change',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['catalog', 'mount', 'call', 'exec', 'unmount', 'status'] },
        id: { type: 'string', minLength: 1, maxLength: 120 },
        tool: { type: 'string', minLength: 1, maxLength: 120 },
        args: { type: 'object' },
        ttlMs: { type: 'integer', minimum: 1 },
        force: { type: 'boolean' },
        config: { type: 'object' },
      },
    },
  },
  {
    name: 'read_file',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'write_file',
    parameters: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
    },
  },
  {
    name: 'edit_file',
    parameters: {
      type: 'object',
      required: ['path', 'old_string', 'new_string'],
      properties: {
        path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
    },
  },
  {
    name: 'append_file',
    parameters: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
    },
  },
  {
    name: 'delete_file',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'move_file',
    parameters: {
      type: 'object',
      required: ['from', 'to'],
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'list_files',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string' },
      },
    },
  },
  {
    name: 'glob_files',
    parameters: {
      type: 'object',
      required: ['glob_pattern'],
      properties: {
        glob_pattern: { type: 'string' },
        target_directory: { type: 'string' },
      },
    },
  },
  {
    name: 'grep_files',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        output_mode: { type: 'string' },
        ignore_case: { type: 'boolean' },
        context: { type: 'integer' },
        head_limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'save_blob',
    parameters: {
      type: 'object',
      required: ['handle', 'path'],
      properties: {
        handle: { type: 'string' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'console_send',
    parameters: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
      },
    },
  },
  {
    name: 'web_search',
    parameters: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string' },
        mode: { type: 'string' },
        fresh: { type: 'string' },
        n: { type: 'integer' },
      },
    },
  },
  {
    name: 'end_turn',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
]);

const WORKSPACE_ERROR_CODES = [
  'WORKSPACE_BINARY_FILE',
  'WORKSPACE_CLOSED',
  'WORKSPACE_CONFLICT',
  'WORKSPACE_CWD_NOT_FOUND',
  'WORKSPACE_EDIT_AMBIGUOUS',
  'WORKSPACE_EDIT_ANCHOR_AMBIGUOUS',
  'WORKSPACE_EDIT_ANCHOR_MISMATCH',
  'WORKSPACE_EDIT_INVALID_ANCHOR',
  'WORKSPACE_EDIT_NOT_FOUND',
  'WORKSPACE_EDIT_OUT_OF_RANGE',
  'WORKSPACE_EDIT_OVERLAP',
  'WORKSPACE_FILE_TOO_LARGE',
  'WORKSPACE_INVALID_UTF8',
  'WORKSPACE_JOBS_CLOSED',
  'WORKSPACE_JOBS_UNAVAILABLE',
  'WORKSPACE_JOB_INPUT_UNAVAILABLE',
  'WORKSPACE_JOB_INVALID_UNTIL',
  'WORKSPACE_JOB_NOT_FOUND',
  'WORKSPACE_JOB_NOT_RUNNING',
  'WORKSPACE_NOT_FILE',
  'WORKSPACE_NOT_FOUND',
  'WORKSPACE_SEARCH_INVALID_PATTERN',
  'WORKSPACE_SESSIONS_CLOSED',
  'WORKSPACE_SESSION_NOT_RUNNING',
  'WORKSPACE_SYMBOL_NOT_FOUND',
  'WORKSPACE_SYNTAX_ERROR',
  'WORKSPACE_TOOL_UNAVAILABLE',
  'WORKSPACE_TRANSPORT_RESYNCED',
  'WORKSPACE_UNKNOWN_TOOL',
  'WSE_PREIMAGE_BLOB_MISSING',
  'WSE_PREIMAGE_NOT_FOUND',
  'WSE_PREIMAGE_UNCOMMITTED',
];

const PEER_ERROR_CODES = [
  'BODY_TOO_LARGE',
  'FENCE_REQUIRED',
  'HOP_LIMIT_EXCEEDED',
  'HOST_UNAVAILABLE',
  'INSECURE_TOKEN_FILE',
  'INVALID_ARGS',
  'INVALID_ASSIGNMENT_REV',
  'INVALID_AWAITING_ASYNC',
  'INVALID_CALLBACK_TIMEOUT',
  'INVALID_EPOCH',
  'INVALID_GOAL',
  'INVALID_HOP',
  'INVALID_IDLE_STALL_NOTIFY_MS',
  'INVALID_JSON',
  'INVALID_KIND',
  'INVALID_LOOPBACK_URL',
  'INVALID_MAX_HOPS',
  'INVALID_NEXT_ACTION',
  'INVALID_PORT',
  'INVALID_REPORT_ARGS',
  'INVALID_REPORT_SEQ',
  'INVALID_REPORT_STATUS',
  'INVALID_SUMMARY',
  'INVALID_TASK_ID',
  'INVALID_TEXT',
  'INVALID_TOKEN_FILE',
  'INVALID_TOKEN_FORMAT',
  'INVALID_WORKDIR',
  'JSON_OBJECT_REQUIRED',
  'MAX_HOPS_CANNOT_INCREASE',
  'NON_LOOPBACK_HOST_FORBIDDEN',
  'NON_LOOPBACK_URL_FORBIDDEN',
  'NON_MONOTONIC_HOP',
  'NO_ACTIVE_TASK',
  'OUT_OF_ORDER_REPORT_SEQ',
  'PEER_STREAM_NOT_STARTED',
  'REPORT_SEQ_CONFLICT',
  'STALE_ASSIGNMENT_REV',
  'STALE_EPOCH',
  'STALE_HOP',
  'STALE_REPORT_SEQ',
  'STATE_FILE_CORRUPTED',
  'SUPERSEDED_BY_NEW_DISPATCH',
  'TASK_ALREADY_CANCELLED',
  'TASK_ALREADY_DONE',
  'TASK_ALREADY_FAILED',
  'TASK_CANCELLED',
  'TASK_NOT_FOUND',
  'TASK_TERMINAL_BLOCKED',
  'TASK_TERMINAL_CANCELLED',
  'TASK_TERMINAL_DONE',
  'TASK_TERMINAL_FAILED',
  'TOKEN_FILE_REQUIRED',
  'TOKEN_REQUIRED',
];

const OPERATOR_ERROR_CODES = [
  'ERR_CARD_LOAD_FAILED',
  'ERR_HOST_LEASE_REVOKED',
  'ERR_INVALID_ACTION',
  'ERR_INVALID_ARGS',
  'ERR_INVALID_CONFIG',
  'ERR_INVALID_WORLD',
  'ERR_PROTECTED_WORLD',
  'ERR_SUBPROCESS_ERROR',
  'ERR_TOOL_NAME_CONFLICT',
  'ERR_UNKNOWN_TOOL',
  'ERR_UNKNOWN_WORLD',
  'ERR_WORLD_NOT_MOUNTED',
  'ERR_WORLD_START_FAILED',
  'ERR_WORLD_START_TIMEOUT',
  'ERR_WORLD_STOP_TIMEOUT',
  'ERR_WORLD_UNMOUNTING',
  'WORLD_STOPPING',
];

export const BUILTIN_ERROR_CODES_BY_WORLD = Object.freeze({
  'workspace-edit': new Set(WORKSPACE_ERROR_CODES),
  'workspace-shell': new Set(WORKSPACE_ERROR_CODES),
  'ops-verification': new Set(WORKSPACE_ERROR_CODES),
  'delegation-peer': new Set(PEER_ERROR_CODES),
  'world-operator': new Set(OPERATOR_ERROR_CODES),
  'hot-change': new Set(OPERATOR_ERROR_CODES),
  'cortico-core': new Set([]),
});

/**
 * Returns a fresh contracts object built purely from the bundled Cortico + Step 1/2 schemas.
 */
export function getBuiltinContracts() {
  const tools = new Map();
  const toolOwnerWorld = new Map();
  for (const spec of BUILTIN_TOOL_SCHEMAS) {
    tools.set(spec.name, structuredClone(spec));
    toolOwnerWorld.set(spec.name, BUILTIN_TOOL_OWNERS[spec.name] || 'cortico-core');
  }

  const errorCodesByWorld = {};
  const allKnownCodes = new Set();
  for (const [worldId, codeSet] of Object.entries(BUILTIN_ERROR_CODES_BY_WORLD)) {
    errorCodesByWorld[worldId] = new Set(codeSet);
    for (const code of codeSet) allKnownCodes.add(code);
  }

  const canonicalTools = [...tools.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, spec]) => ({ name: spec.name, parameters: spec.parameters }));

  const schemaHash = createHash('sha256').update(JSON.stringify(canonicalTools)).digest('hex');

  return {
    source: 'builtin',
    schemaHash,
    tools,
    toolOwnerWorld,
    errorCodesByWorld,
    allKnownCodes,
    residentProtectedWorlds: new Set(RESIDENT_PROTECTED_WORLDS),
    summary: {
      toolCount: tools.size,
      codeCounts: Object.fromEntries(Object.entries(errorCodesByWorld).map(([k, v]) => [k, v.size])),
      totalKnownCodes: allKnownCodes.size,
    },
  };
}
