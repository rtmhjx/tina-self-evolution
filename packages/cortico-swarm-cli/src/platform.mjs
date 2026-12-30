import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
export const RM_RETRY_OPTS = Object.freeze({ recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/**
 * Ambient credentials and shell/Node hooks stay with the launcher. Each
 * service gets a private home and only the credentials supplied to its role.
 */
export function serviceEnv(home, source = process.env) {
  const keep = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i;
  const env = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(source)) {
    if (keep.test(key)) env[key] = source[key];
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/**
 * Create a structured CLI/SDK error with a machine-readable code.
 *
 * @param {string} code
 * @param {string} message
 * @param {object} [extra]
 * @returns {Error}
 */
export function swarmError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export function isWindows(platform = process.platform) {
  return platform === 'win32';
}

export function normalizeHost(host) {
  if (typeof host !== 'string') return '';
  return host.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

export function isLoopbackHost(host) {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(ipv4) && ipv4.split('.').every((n) => Number(n) <= 255);
}

/**
 * Enforce loopback-only binding host (127.0.0.1 / ::1 / localhost).
 *
 * @param {string} host
 * @param {string} [label='bindHost']
 * @returns {string}
 */
export function assertLoopbackHost(host, label = 'bindHost') {
  const normalized = normalizeHost(host);
  if (!isLoopbackHost(normalized)) {
    throw swarmError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `${label} must be a loopback host (127.0.0.1, ::1, localhost); got ${JSON.stringify(host)}`,
    );
  }
  return normalized;
}

/**
 * Enforce loopback-only HTTP(S) URL.
 *
 * @param {string} rawUrl
 * @param {string} [label='url']
 * @returns {URL}
 */
export function assertLoopbackUrl(rawUrl, label = 'url') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw swarmError('INVALID_LOOPBACK_URL', `${label} must be a non-empty URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw swarmError('INVALID_LOOPBACK_URL', `${label} is not a valid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw swarmError('INVALID_LOOPBACK_URL', `${label} must use http or https`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw swarmError('NON_LOOPBACK_URL_FORBIDDEN', `${label} must target a loopback host; got ${parsed.hostname}`);
  }
  return parsed;
}

/**
 * Validate a worker identifier so it cannot escape directories or break git branch names.
 *
 * @param {string} workerId
 * @returns {string}
 */
export function assertValidWorkerId(workerId) {
  const clean = String(workerId ?? '').trim();
  if (!clean || !/^[a-z0-9][a-z0-9._-]{0,47}$/i.test(clean) || clean.includes('..')) {
    throw swarmError(
      'INVALID_WORKER_ID',
      `Worker id must match ^[a-z0-9][a-z0-9._-]{0,47}$ without ".."; got ${JSON.stringify(workerId)}`,
    );
  }
  return clean;
}

/**
 * Resolve the swarm workspace root directory (defaults to ./.cortico-swarm).
 *
 * @param {string} [dirOpt]
 * @param {string} [cwd=process.cwd()]
 * @returns {string}
 */
export function resolveSwarmDir(dirOpt, cwd = process.cwd()) {
  if (typeof dirOpt === 'string' && dirOpt.trim()) {
    return isAbsolute(dirOpt.trim()) ? resolve(dirOpt.trim()) : resolve(cwd, dirOpt.trim());
  }
  return resolve(cwd, '.cortico-swarm');
}

/**
 * Resolve a path stored inside swarm.json / workers.json relative to swarmDir.
 *
 * @param {string} swarmDir
 * @param {string} rawPath
 * @returns {string}
 */
export function resolveWithinSwarmDir(swarmDir, rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) throw swarmError('INVALID_PATH', 'Expected non-empty path');
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(swarmDir, trimmed);
}

/**
 * Build the platform-appropriate process-tree termination specification.
 *
 * @param {number} pid
 * @param {{ platform?: string, signal?: string }} [options]
 * @returns {object}
 */
export function buildKillCommand(pid, { platform = process.platform, signal = 'SIGTERM' } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw swarmError('INVALID_PID', `Expected positive integer PID; got ${pid}`);
  }
  if (isWindows(platform)) {
    return {
      platform: 'win32',
      kind: 'taskkill',
      command: 'taskkill',
      args: ['/PID', String(pid), '/T', '/F'],
      options: { windowsHide: true, timeout: 5000 },
    };
  }
  return {
    platform,
    kind: 'pgkill',
    pgid: -pid,
    pid,
    signal,
  };
}

/**
 * Format a Windows ACL restriction hint for secret token files.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function windowsAclHint(filePath) {
  return `icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"`;
}

/**
 * Write a secret file with owner-only POSIX permissions (0600) or Windows ACL advice.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {{ platform?: string }} [options]
 */
export function writePrivateFile(filePath, content, { platform = process.platform } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, ...(isWindows(platform) ? {} : { mode: 0o700 }) });
  if (!isWindows(platform)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Directory permissions may be constrained by mount options.
    }
  }
  writeFileSync(filePath, content, {
    encoding: 'utf8',
    ...(isWindows(platform) ? {} : { mode: 0o600 }),
  });
  if (!isWindows(platform)) {
    chmodSync(filePath, 0o600);
  }
  return {
    path: filePath,
    mode: isWindows(platform) ? 'win32-acl' : '0600',
    ...(isWindows(platform) ? { aclHint: windowsAclHint(filePath) } : {}),
  };
}

/**
 * Verify a token file exists, is non-empty, and enforces private permissions on POSIX.
 *
 * @param {string} filePath
 * @param {{ platform?: string }} [options]
 */
export function checkPrivateFileMode(filePath, { platform = process.platform } = {}) {
  if (!existsSync(filePath)) {
    return { ok: false, exists: false, reason: 'MISSING', fix: `Run cortico-swarm init or create ${filePath}` };
  }
  let st;
  try {
    st = statSync(filePath);
  } catch (err) {
    return { ok: false, exists: false, reason: err.code || 'STAT_ERROR', message: err.message };
  }
  if (!st.isFile()) {
    return { ok: false, exists: true, reason: 'NOT_A_FILE', fix: `Replace ${filePath} with a regular file` };
  }
  const token = readFileSync(filePath, 'utf8').trim();
  if (!token || /\s/.test(token)) {
    return { ok: false, exists: true, reason: 'INVALID_TOKEN_CONTENT', fix: `Regenerate ${filePath} with cortico-swarm init --force` };
  }
  if (!isWindows(platform)) {
    const perm = st.mode & 0o777;
    if ((perm & 0o077) !== 0) {
      return {
        ok: false,
        exists: true,
        reason: 'INSECURE_MODE',
        modeOctal: `0${perm.toString(8)}`,
        fix: `chmod 600 "${filePath}"`,
      };
    }
    return { ok: true, exists: true, modeOctal: `0${perm.toString(8)}` };
  }
  return { ok: true, exists: true, modeOctal: 'win32-acl', aclHint: windowsAclHint(filePath) };
}

/**
 * Atomically write UTF-8 text via a same-directory temp file and rename.
 *
 * @param {string} filePath
 * @param {string} text
 */
export function atomicWriteText(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, text, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure when rename fails.
    }
    throw err;
  }
}

export function atomicWriteJson(filePath, payload) {
  atomicWriteText(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Probe whether a loopback TCP port is currently free to bind.
 *
 * @param {number} port
 * @param {string} [host='127.0.0.1']
 * @returns {Promise<{ available: boolean, code?: string, message?: string }>}
 */
export function isPortAvailable(port, host = '127.0.0.1') {
  assertLoopbackHost(host, 'port probe host');
  return new Promise((resolveProbe) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err) => {
      resolveProbe({ available: false, code: err.code || 'PORT_ERROR', message: err.message });
    });
    srv.once('listening', () => {
      srv.close(() => resolveProbe({ available: true }));
    });
    srv.listen(port, host);
  });
}

export function removeDirSafe(dirPath) {
  rmSync(dirPath, RM_RETRY_OPTS);
}

/**
 * Walk ancestor node_modules directories to locate a package folder even when
 * its exports map omits ./package.json.
 *
 * @param {string} pkgName
 * @param {string[]} [startDirs]
 * @returns {string | null}
 */
export function findNodeModulesPackageDir(pkgName, startDirs = [process.cwd()]) {
  const parts = String(pkgName || "").split("/").filter(Boolean);
  if (parts.length === 0) return null;
  for (const start of startDirs) {
    if (!start) continue;
    let cur = resolve(start);
    while (true) {
      const candidate = join(cur, "node_modules", ...parts);
      if (existsSync(join(candidate, "package.json"))) {
        return candidate;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}
