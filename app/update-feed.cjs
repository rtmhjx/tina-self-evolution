/** Trust is configured by the installer owner, outside the files an update can replace. */
const { createHash, createPublicKey, verify } = require('node:crypto');
const { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } = require('node:fs');
const { basename, isAbsolute, relative, resolve, sep } = require('node:path');
const { readTextFile } = require('./read-text.cjs');
const { serviceOrigin } = require('./service-origin.cjs');

const { appId: APP, slug, base } = require('./product.cjs');
const MAX_METADATA = 16 * 1024;
const MAX_ARTIFACT = 4 * 1024 ** 3;
const MAX_VALIDITY = 30 * 86_400_000;
const VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}(?:-(?:beta|rc|tina)\.(?:0|[1-9]\d{0,8}))?$/;

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function outside(root, file) {
  const path = relative(root, file);
  return isAbsolute(path) || path.startsWith('..' + sep);
}

/** The config contains an SPKI public key. No key or URL from the server can change the trust anchor. */
function loadPolicy(file, programDir) {
  try {
    if (!file || !isAbsolute(file) || !outside(programDir, resolve(file))) return null;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_METADATA || !outside(realpathSync(programDir), realpathSync(file))) return null;
    const data = JSON.parse(readTextFile(file));
    if (!exact(data, ['origin', 'publicKey'])) return null;
    const origin = serviceOrigin(data.origin);
    if (!origin || typeof data.publicKey !== 'string'
      || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\s*$/.test(data.publicKey)) return null;
    const key = createPublicKey(data.publicKey);
    if (key.asymmetricKeyType !== 'ed25519') return null;
    const fingerprint = createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');
    return Object.freeze({
      origin, key, fingerprint,
      check() {
        const fresh = loadPolicy(file, programDir);
        if (fresh?.origin !== origin || fresh.fingerprint !== fingerprint) throw new Error('OTA_POLICY_CHANGED');
      },
    });
  } catch { return null; }
}

function artifactName(platform, arch, version) {
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('OTA_VERSION');
  if (platform === 'linux' && arch === 'x64') return `${slug}-${version}-linux-x64.AppImage`;
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return `${slug}-Setup-${version}${arch === 'arm64' ? '-arm64' : ''}.exe`;
  }
  throw new Error('OTA_TARGET');
}

function manifestName(platform, arch) {
  // Retain the published name of the original feed. Siblings can use the same origin.
  return `${base ? 'tina' : slug}-${platform}-${arch}.json`;
}

/** The release command and the app hash the same bytes. Memory use is independent of installer size. */
function measure(file, expectedSize) {
  if (!lstatSync(file).isFile()) throw new Error('OTA_FILE');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_ARTIFACT
      || (expectedSize !== undefined && expectedSize !== stat.size)) throw new Error('OTA_SIZE');
    const hash = createHash('sha512');
    const buffer = Buffer.allocUnsafe(512 * 1024);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) break;
      size += n;
      if (size > stat.size) throw new Error('OTA_SIZE');
      hash.update(buffer.subarray(0, n));
    }
    if (size !== stat.size) throw new Error('OTA_SIZE');
    return { size, sha512: hash.digest('base64') };
  } finally { closeSync(fd); }
}

function validBytes(base64) {
  return typeof base64 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(base64)
    && Buffer.from(base64, 'base64').toString('base64') === base64;
}

function validate(release, { origin, platform, arch }, now) {
  if (!exact(release, ['app', 'origin', 'platform', 'arch', 'version', 'expires', 'file', 'size', 'sha512'])
    || release.app !== APP || release.origin !== origin || release.platform !== platform || release.arch !== arch
    || release.file !== artifactName(platform, arch, release.version)
    || !Number.isSafeInteger(release.size) || release.size <= 0 || release.size > MAX_ARTIFACT
    || !validBytes(release.sha512)) throw new Error('OTA_RELEASE');
  if (!Number.isSafeInteger(release.expires) || release.expires <= now || release.expires > now + MAX_VALIDITY) {
    throw new Error('OTA_EXPIRY');
  }
  return Object.freeze(release);
}

function prepare(target, version, file, expires, now = Date.now()) {
  const { origin, platform, arch } = target;
  if (!origin || origin !== serviceOrigin(origin)) throw new Error('OTA_ORIGIN');
  return validate({ app: APP, origin, platform, arch, version, expires, file: basename(file), ...measure(file) }, target, now);
}

/** Verify the exact payload bytes before interpreting any field. No JSON canonicalization is needed. */
function authenticate(envelope, policy, platform, arch, now = Date.now()) {
  if (!exact(envelope, ['payload', 'signature']) || typeof envelope.payload !== 'string'
    || !validBytes(envelope.signature)
    || !verify(null, Buffer.from(envelope.payload, 'utf8'), policy.key, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('OTA_SIGNATURE');
  }
  return validate(JSON.parse(envelope.payload), { origin: policy.origin, platform, arch }, now);
}

function verifyArtifact(file, release) {
  if (measure(file, release.size).sha512 !== release.sha512) throw new Error('OTA_DIGEST');
}

async function readEnvelope(response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_METADATA) {
    await response.body?.cancel();
    throw new Error('OTA_METADATA');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_METADATA) throw new Error('OTA_METADATA');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** A custom electron-updater provider. Only the single signed installer URL enters its download session. */
class SignedProvider {
  constructor({ source }) { this.source = source; }

  // electron-updater normally passes a per-machine staging ID. No rollout identifier goes on the wire.
  setRequestHeaders() {}

  async getLatestVersion() {
    const { policy, platform, arch, fetchImpl, now, signal } = this.source;
    signal.throwIfAborted();
    policy.check();
    const url = new URL(manifestName(platform, arch), policy.origin);
    const response = await fetchImpl(url, {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const release = authenticate(await readEnvelope(response), policy, platform, arch, now());
    signal.throwIfAborted();
    policy.check();
    const file = Object.freeze({ url: release.file, size: release.size, sha512: release.sha512 });
    const info = Object.freeze({ version: release.version, files: Object.freeze([file]) });
    this.source.verified.set(info, release);
    return info;
  }

  resolveFiles(info) {
    const release = this.source.verified.get(info);
    if (!release || this.source.active !== release) throw new Error('OTA_UNVERIFIED');
    return [{ url: new URL(release.file, release.origin), info: info.files[0] }];
  }
}

/** Limit redirects and bodies in electron-updater's dedicated session, separate from the settings browser. */
function confineDownloads(webRequest, source) {
  const match = (url) => source.active && url === new URL(source.active.file, source.active.origin).href;
  webRequest.onBeforeRequest((request, answer) => {
    answer({ cancel: request.method !== 'GET' || !match(request.url) });
  });
  webRequest.onHeadersReceived((response, answer) => {
    const headers = Object.entries(response.responseHeaders ?? {});
    const length = headers.find(([name]) => name.toLowerCase() === 'content-length')?.[1];
    const encoded = headers.some(([name]) => name.toLowerCase() === 'content-encoding');
    answer({ cancel: !match(response.url) || response.statusCode !== 200 || encoded
      || length?.length !== 1 || Number(length[0]) !== source.active.size });
  });
}

module.exports = {
  loadPolicy, artifactName, manifestName, measure, prepare, authenticate, verifyArtifact,
  SignedProvider, confineDownloads,
};
