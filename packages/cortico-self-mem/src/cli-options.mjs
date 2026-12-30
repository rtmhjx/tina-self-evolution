// Shared by the installed CLI and both direct server entry points.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { TRUE_VALUES } from './api-schema.mjs';

const BOOLEAN_FLAGS = new Set([
  'json',
  'shared-sources',
  'no-vacuum',
  'allow-insecure-remote',
  'disable-rollback',
  'include-automation',
  'stdin',
  'append',
  'no-self-patch',
  'allow-cross-ledger-write',
  'no-cross-ledger-write',
  'help',
]);

export function parseFlags(argv) {
  const positionals = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (arg === '-h') {
      flags.set('h', true);
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { positionals, flags };
}

export function value(flags, key, fallback) {
  if (!flags.has(key)) return fallback;
  const val = flags.get(key);
  if (typeof val !== 'string' || !val.trim()) throw new Error(`--${key} requires a value`);
  return val;
}

const env = (key) => process.env[`SELF_MEM_${key}`] || process.env[`CORTICO_SELF_MEM_${key}`] || '';
const enabled = (flags, key) => TRUE_VALUES.has(String(flags.get(key) ?? env(key.toUpperCase().replaceAll('-', '_'))).toLowerCase());

export function storeOptions(flags) {
  // Choosing a local directory must not silently inherit another deployment's
  // split roots. Conversely a split deployment needs both sides of its store.
  const local = flags.has('dir');
  const authorityDir = value(flags, 'authority-dir', local ? '' : env('AUTHORITY_DIR'));
  const deviceDir = value(flags, 'device-dir', local ? '' : env('DEVICE_DIR'));
  if (local && (authorityDir || deviceDir)) throw new Error('Choose --dir or the paired --authority-dir and --device-dir');
  if (Boolean(authorityDir) !== Boolean(deviceDir)) throw new Error('Provide both --authority-dir and --device-dir');
  const ledgerMode = value(flags, 'ledger-mode', env('LEDGER_MODE'));
  return {
    ...(authorityDir ? { authorityDir: resolve(authorityDir), deviceDir: resolve(deviceDir) }
      : { dataDir: resolve(value(flags, 'dir', env('DIR') || join(homedir(), '.cortico-self-mem'))) }),
    ...(flags.has('canvas') ? { canvasFilename: value(flags, 'canvas') } : {}),
    ...(ledgerMode ? { ledgerMode } : {}),
    ...(enabled(flags, 'shared-sources') ? { sharedSourcesDb: true } : {}),
  };
}

export function mcpOptions(flags, overrides = {}) {
  flags = new Map(flags);
  for (const [key, val] of [['dir', overrides.dir ?? overrides.dataDir], ['authority-dir', overrides.authorityDir],
    ['device-dir', overrides.deviceDir], ['remote-url', overrides.remoteUrl]]) {
    if (val) flags.set(key, val);
  }
  const local = ['dir', 'authority-dir', 'device-dir'].some((key) => flags.has(key));
  const remoteUrl = overrides.remoteUrl ?? value(flags, 'remote-url', local ? '' : env('URL'));
  if (local && remoteUrl) throw new Error('Choose a local store or --remote-url');
  const toolSurface = value(flags, 'tool-surface', 'v1');
  const cross = flags.has('allow-cross-ledger-write');
  const own = flags.has('no-cross-ledger-write');
  if (cross && own) throw new Error('Choose one cross-window ledger setting');
  return {
    ...(remoteUrl ? { remoteUrl } : storeOptions(flags)),
    remoteToken: value(flags, 'remote-token', env('TOKEN')),
    agent: value(flags, 'agent', env('AGENT_ID') || 'mcp-agent'),
    maxChars: Number(value(flags, 'max-chars', env('MAX_CHARS') || 16000)),
    toolSurface,
    allowSelfPatch: !enabled(flags, 'no-self-patch'),
    ...(own || cross ? { allowCrossLedgerWrite: !own && enabled(flags, 'allow-cross-ledger-write') } : {}),
    ...overrides,
  };
}

export async function serveHttp(flags, createServer) {
  const host = value(flags, 'host', env('HOST') || '127.0.0.1');
  const port = Number(value(flags, 'port', env('PORT') || 4310));
  const srv = createServer({
    ...storeOptions(flags),
    token: value(flags, 'token', env('TOKEN')),
    allowInsecureRemote: enabled(flags, 'allow-insecure-remote'),
    allowRollback: !enabled(flags, 'disable-rollback'),
    allowSelfPatch: !enabled(flags, 'no-self-patch'),
  });
  try {
    const info = await srv.listen(port, host);
    console.log(`[cortico-self-mem] HTTP server listening on ${info.url}`);
  } catch (error) {
    await srv.close();
    throw error;
  }
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return 0;
}
