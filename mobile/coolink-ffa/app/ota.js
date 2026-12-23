/**
 * Minimal OTA update manifest validator & client for CooLink MVP.
 *
 * Aligns with CooDock's `private-update.mjs` manifest contract:
 *   { versionCode, versionName, file | apkUrl | downloadUrl, sha256, size?, changelog | notes?, publishedAt? }
 *
 * Security invariants:
 *   - Public OTA base URLs and APK URLs must use HTTPS (no embedded credentials).
 *   - APK download URL must stay same-origin with the configured OTA base URL.
 *   - SHA-256 must be 64 lowercase hex characters.
 */
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_APK_BYTES = 200 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const APK_BASENAME = /^[A-Za-z0-9._-]+\.apk$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

export function normalizeOtaBaseUrl(raw, { allowHttpLocalhost = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Invalid OTA base URL');
  }
  if (url.username || url.password) {
    throw new Error('OTA URL must not include credentials');
  }
  const isHttps = url.protocol === 'https:';
  const isLocalHttp = allowHttpLocalhost && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new Error('OTA base URL must use HTTPS');
  }
  url.hash = '';
  url.search = '';
  const cleanPath = url.pathname.replace(/\/+$/, '');
  url.pathname = cleanPath || '/';
  return url.toString().replace(/\/+$/, '');
}

export function resolveManifestUrl(baseUrl, opts = {}) {
  const normalized = normalizeOtaBaseUrl(baseUrl, opts);
  if (!normalized) throw new Error('OTA base URL is not configured');
  if (normalized.toLowerCase().endsWith('.json')) return normalized;
  return `${normalized}/latest.json`;
}

export function resolveApkUrl(rawFile, baseUrl, opts = {}) {
  const normalizedBase = normalizeOtaBaseUrl(baseUrl, opts);
  if (!normalizedBase) throw new Error('OTA base URL is not configured');
  const base = new URL(normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`);
  const value = String(rawFile ?? '').trim();
  if (!value) throw new Error('Manifest missing APK file or URL');

  let resolved;
  if (/^https?:/i.test(value)) {
    resolved = new URL(value);
  } else {
    if (value.includes('..') || value.startsWith('/') || value.includes('\\')) {
      throw new Error('Manifest APK path must be a safe basename');
    }
    if (!APK_BASENAME.test(value)) {
      throw new Error('Manifest APK filename contains invalid characters');
    }
    resolved = new URL(value, base);
  }

  if (resolved.username || resolved.password) {
    throw new Error('Manifest APK URL must not include credentials');
  }
  const isHttps = resolved.protocol === 'https:';
  const isLocalHttp = opts.allowHttpLocalhost && resolved.protocol === 'http:' && isLoopbackHost(resolved.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new Error('Manifest APK URL must use HTTPS');
  }
  if (resolved.origin !== base.origin) {
    throw new Error('Manifest APK URL must match OTA base origin');
  }
  return resolved.toString();
}

export function validateOtaManifest(raw, { baseUrl = '', allowHttpLocalhost = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('OTA manifest must be a JSON object');
  }
  const versionCode = Number(raw.versionCode);
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error('Manifest versionCode must be a positive safe integer');
  }
  const versionName = String(raw.versionName ?? '').trim();
  if (!versionName || versionName.length > 256) {
    throw new Error('Manifest versionName must be a non-empty string (<= 256 chars)');
  }
  const sha256 = String(raw.sha256 ?? '').trim().toLowerCase();
  if (!SHA256_HEX.test(sha256)) {
    throw new Error('Manifest sha256 must be 64 lowercase hex characters');
  }
  let size = null;
  if (raw.size !== undefined && raw.size !== null && raw.size !== '') {
    size = Number(raw.size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_APK_BYTES) {
      throw new Error('Manifest size must be between 1 and 209715200 bytes');
    }
  }
  const rawFile = raw.file ?? raw.apkUrl ?? raw.downloadUrl ?? '';
  const apkUrl = baseUrl
    ? resolveApkUrl(rawFile, baseUrl, { allowHttpLocalhost })
    : String(rawFile).trim();
  if (!apkUrl) {
    throw new Error('Manifest missing APK file or URL');
  }
  const changelog = String(raw.changelog ?? raw.notes ?? '').trim().slice(0, 4000);
  const publishedAt = String(raw.publishedAt ?? '').trim().slice(0, 64);
  return {
    versionCode,
    versionName,
    file: typeof raw.file === 'string' ? raw.file.trim() : '',
    apkUrl,
    sha256,
    size,
    changelog,
    publishedAt,
  };
}

export function isUpdateAvailable(manifest, currentVersionCode) {
  const localCode = Number(currentVersionCode);
  if (!manifest || !Number.isSafeInteger(manifest.versionCode)) return false;
  if (!Number.isSafeInteger(localCode) || localCode < 0) return false;
  return manifest.versionCode > localCode;
}

export function createOtaClient({
  native = null,
  fetchImpl = globalThis.fetch,
  storage = globalThis.localStorage,
  baseUrl = '',
  currentVersionCode = 0,
  currentVersionName = '0.0.0',
  allowHttpLocalhost = false,
} = {}) {
  const STORAGE_KEY = 'coolink.ota.v1';
  let enabled = true;
  let localCode = Number(currentVersionCode) || 0;
  let localName = String(currentVersionName || '0.0.0');
  let currentBase = baseUrl ? normalizeOtaBaseUrl(baseUrl, { allowHttpLocalhost }) : '';
  let lastManifest = null;
  let lastCheckedAt = null;
  let lastError = '';
  let busy = false;
  let progress = null;
  const listeners = new Set();

  const emit = () => { for (const fn of listeners) fn(getState()); };

  function getState() {
    return {
      enabled,
      baseUrl: currentBase,
      currentVersionCode: localCode,
      currentVersionName: localName,
      lastManifest,
      lastCheckedAt,
      lastError,
      busy,
      progress,
      updateAvailable: isUpdateAvailable(lastManifest, localCode),
    };
  }

  function persistBaseUrl() {
    try { storage?.setItem(STORAGE_KEY, JSON.stringify({ baseUrl: currentBase })); } catch { /* ignore */ }
  }

  async function load() {
    if (native?.ota?.getInfo) {
      const info = await native.ota.getInfo().catch(() => null);
      if (info && typeof info === 'object') {
        enabled = info.enabled !== false;
        if (Number.isSafeInteger(Number(info.versionCode)) && Number(info.versionCode) > 0) {
          localCode = Number(info.versionCode);
        }
        if (info.versionName) localName = String(info.versionName);
        if (!currentBase && info.defaultBaseUrl) {
          try { currentBase = normalizeOtaBaseUrl(info.defaultBaseUrl, { allowHttpLocalhost }); } catch { /* ignore */ }
        }
      }
    }
    if (!currentBase) {
      try {
        const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
        if (saved?.baseUrl) currentBase = normalizeOtaBaseUrl(saved.baseUrl, { allowHttpLocalhost });
      } catch { /* ignore */ }
    }
    emit();
    return getState();
  }

  async function check(overrideBaseUrl) {
    if (!enabled) return { ok: false, disabled: true, updateAvailable: false };
    const target = overrideBaseUrl !== undefined ? String(overrideBaseUrl).trim() : currentBase;
    if (!target) throw new Error('请先填写 OTA 更新源 HTTPS 地址');
    const normalized = normalizeOtaBaseUrl(target, { allowHttpLocalhost });
    currentBase = normalized;
    persistBaseUrl();
    const manifestUrl = resolveManifestUrl(normalized, { allowHttpLocalhost });
    lastError = '';
    busy = true;
    emit();
    try {
      let rawPayload;
      if (native?.ota?.check) {
        const res = await native.ota.check({ baseUrl: normalized, manifestUrl });
        if (res?.manifest) rawPayload = res.manifest;
        else if (res?.data) rawPayload = res.data;
        else rawPayload = res;
      } else {
        const res = await fetchImpl(manifestUrl, {
          method: 'GET',
          headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
          redirect: 'error',
        });
        if (!res.ok) throw new Error(`清单请求失败 (HTTP ${res.status})`);
        const text = await res.text();
        if (text.length > MAX_MANIFEST_BYTES) throw new Error('更新清单超过大小上限');
        rawPayload = JSON.parse(text);
      }
      const manifest = validateOtaManifest(rawPayload, { baseUrl: normalized, allowHttpLocalhost });
      lastManifest = manifest;
      lastCheckedAt = new Date().toISOString();
      return {
        ok: true,
        manifestUrl,
        currentVersionCode: localCode,
        currentVersionName: localName,
        updateAvailable: isUpdateAvailable(manifest, localCode),
        manifest,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      busy = false;
      emit();
    }
  }

  async function downloadAndInstall(manifest = lastManifest) {
    if (!enabled) throw new Error('当前构建未启用应用内 OTA 更新');
    if (!manifest) throw new Error('请先检查更新');
    if (!native?.ota?.install) throw new Error('请在 Android 客户端中执行下载与安装');
    const validated = validateOtaManifest(manifest, { baseUrl: currentBase, allowHttpLocalhost });
    lastError = '';
    busy = true;
    progress = { downloaded: 0, total: validated.size || 0 };
    emit();
    try {
      return await native.ota.install({
        baseUrl: currentBase,
        apkUrl: validated.apkUrl,
        sha256: validated.sha256,
        size: validated.size,
        versionCode: validated.versionCode,
        versionName: validated.versionName,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      busy = false;
      progress = null;
      emit();
    }
  }

  return {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    getState,
    load,
    setBaseUrl(nextUrl) {
      currentBase = nextUrl ? normalizeOtaBaseUrl(nextUrl, { allowHttpLocalhost }) : '';
      lastError = '';
      persistBaseUrl();
      emit();
      return currentBase;
    },
    check,
    downloadAndInstall,
  };
}

export const OTA_LIMITS = {
  MAX_MANIFEST_BYTES,
  MAX_APK_BYTES,
  SHA256_HEX,
  APK_BASENAME,
};
