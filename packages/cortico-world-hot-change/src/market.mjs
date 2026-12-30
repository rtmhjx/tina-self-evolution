import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DynamicWorldError, ERR } from './errors.mjs';

export const DEFAULT_MARKET_CATALOG_URL =
  'https://raw.githubusercontent.com/Pal-AI-Lab/cortico-extensions/main/catalog.json';

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;

function parseCatalogJson(rawText, source) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const error = new Error(`Invalid market catalog JSON from ${source}: ${err.message}`);
    error.code = 'ERR_MARKET_CATALOG_INVALID';
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const error = new Error(`Market catalog root must be an object (${source})`);
    error.code = 'ERR_MARKET_CATALOG_INVALID';
    throw error;
  }
  const packages = parsed.packages && typeof parsed.packages === 'object' && !Array.isArray(parsed.packages)
    ? parsed.packages
    : null;
  if (!packages) {
    const error = new Error(`Market catalog missing packages map (${source})`);
    error.code = 'ERR_MARKET_CATALOG_INVALID';
    throw error;
  }
  const sticky = parsed.sticky && typeof parsed.sticky === 'object' && !Array.isArray(parsed.sticky)
    ? parsed.sticky
    : {};
  return {
    schema: typeof parsed.schema === 'string' ? parsed.schema : 'unknown',
    sticky,
    packages,
  };
}

function validateUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    const error = new Error(`Invalid market catalog URL: ${url}`);
    error.code = 'ERR_MARKET_INVALID_URL';
    throw error;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const error = new Error(`Unsupported market catalog protocol: ${parsed.protocol}`);
    error.code = 'ERR_MARKET_INVALID_URL';
    throw error;
  }
  return parsed;
}

function readCache(cacheFile, ttlMs, nowMs) {
  if (!cacheFile || !existsSync(cacheFile)) return null;
  try {
    const payload = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!payload || typeof payload !== 'object' || !payload.catalog) return null;
    const cachedAt = Number(payload.cachedAtMs || 0);
    if (ttlMs > 0 && nowMs - cachedAt > ttlMs) return null;
    return parseCatalogJson(JSON.stringify(payload.catalog), cacheFile);
  } catch {
    return null;
  }
}

function writeCache(cacheFile, catalog, nowMs) {
  if (!cacheFile) return;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ cachedAtMs: nowMs, catalog }, null, 2), 'utf8');
  } catch {
    // Cache write failures should not break read-only browsing.
  }
}

export async function loadMarketCatalog(options = {}) {
  if (options.signal?.aborted) throw new DynamicWorldError('ERR_MARKET_ABORTED', 'Market lookup cancelled.');
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const catalogFile = typeof options.catalogFile === 'string' ? options.catalogFile.trim() : '';
  if (catalogFile) {
    if (!existsSync(catalogFile)) {
      const error = new Error(`Market catalog file not found: ${catalogFile}`);
      error.code = 'ERR_MARKET_CATALOG_NOT_FOUND';
      throw error;
    }
    return parseCatalogJson(readFileSync(catalogFile, 'utf8'), catalogFile);
  }

  const cacheFile = typeof options.cacheFile === 'string' ? options.cacheFile.trim() : '';
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  if (!options.forceRefresh) {
    const cached = readCache(cacheFile, cacheTtlMs, nowMs);
    if (cached) return cached;
  }

  const url = typeof options.catalogUrl === 'string' && options.catalogUrl.trim()
    ? options.catalogUrl.trim()
    : DEFAULT_MARKET_CATALOG_URL;
  validateUrl(url);

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    const error = new Error('Fetch implementation unavailable for market catalog');
    error.code = 'ERR_MARKET_FETCH_UNAVAILABLE';
    throw error;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  timer.unref?.();
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const res = await fetchImpl(url, { signal });
    if (!res || !res.ok) {
      const error = new Error(`Market catalog HTTP ${res?.status ?? 'error'}`);
      error.code = 'ERR_MARKET_FETCH_FAILED';
      throw error;
    }
    const text = await res.text();
    signal.throwIfAborted();
    const catalog = parseCatalogJson(text, url);
    writeCache(cacheFile, catalog, nowMs);
    return catalog;
  } catch (err) {
    if (options.signal?.aborted) throw new DynamicWorldError('ERR_MARKET_ABORTED', 'Market lookup cancelled.');
    if (typeof err?.code === 'string' && err.code.startsWith('ERR_MARKET_')) throw err;
    const error = new Error(`Market catalog fetch failed: ${err?.message || String(err)}`);
    error.code = err?.name === 'AbortError' || /timeout/i.test(String(err?.message || ''))
      ? 'ERR_MARKET_TIMEOUT'
      : 'ERR_MARKET_FETCH_FAILED';
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeStickyFlags(stickyMap, pkgName, meta = {}) {
  const raw = stickyMap?.[pkgName];
  const flags = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) flags.push(item.trim());
      else if (item && typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) {
          if (v && !flags.includes(k)) flags.push(k);
        }
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v) flags.push(k);
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    flags.push(raw.trim());
  }
  for (const extra of ['sticky', 'risks', 'warnings']) {
    const val = meta?.[extra];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim() && !flags.includes(item.trim())) {
          flags.push(item.trim());
        }
      }
    }
  }
  return flags;
}

export function browseMarketCatalog(catalog, options = {}) {
  const kindFilter = (options.kind ?? 'world').toString().trim().toLowerCase();
  const query = (options.query ?? '').toString().trim().toLowerCase();
  const excludeUnsafe = options.excludeUnsafe !== false;
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 100) : 20;

  const entries = Object.entries(catalog.packages || {});
  const recommendations = [];
  let skippedUnsafe = 0;

  for (const [pkgName, meta] of entries) {
    const pkgKind = (meta?.kind ?? 'world').toString().trim().toLowerCase();
    if (kindFilter && kindFilter !== 'all' && pkgKind !== kindFilter) continue;
    const stickyFlags = normalizeStickyFlags(catalog.sticky, pkgName, meta);
    const isUnsafe = stickyFlags.some((f) => /unsafe|injection|sensitive/i.test(f));
    if (excludeUnsafe && isUnsafe) {
      skippedUnsafe += 1;
      continue;
    }
    const haystack = [
      pkgName,
      meta?.displayName,
      meta?.description,
      ...(Array.isArray(meta?.keywords) ? meta.keywords : []),
      meta?.author,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (query && !haystack.includes(query)) continue;

    const version = meta?.version || 'latest';
    const npmUrl = meta?.links?.npm || `https://www.npmjs.com/package/${pkgName}`;
    recommendations.push({
      packageName: pkgName,
      kind: pkgKind,
      version,
      displayName: meta?.displayName || pkgName,
      description: meta?.description || '',
      keywords: Array.isArray(meta?.keywords) ? meta.keywords : [],
      author: meta?.author || '',
      stickyFlags,
      riskWarning: stickyFlags.length > 0 ? `Registry flags: ${stickyFlags.join(', ')}` : null,
      npmUrl,
      safeFetchCommand: `npm pack ${pkgName}@${version} --ignore-scripts`,
      installHint: `npm install --no-save --ignore-scripts ${pkgName}@${version}`,
    });
    if (recommendations.length >= limit) break;
  }

  return {
    schema: catalog.schema,
    totalPackages: entries.length,
    kindFilter,
    query,
    excludeUnsafe,
    skippedUnsafe,
    returned: recommendations.length,
    recommendations,
    nextAction: recommendations.length
      ? 'Market entries carry publisher metadata. Local installation and registration are separate.'
      : 'No matches. kind=all includes other categories.',
  };
}

// Only a host setting can select an offline catalog. Queries are evaluated
// locally, so an online catalog request carries no task text or search term.
export async function searchMarket(params, { catalogFile, signal, maxOutputChars = 12_000 } = {}) {
  const { query, kind, limit, excludeUnsafe = false } = params;
  if ((query !== undefined && typeof query !== 'string') ||
      (kind !== undefined && typeof kind !== 'string') ||
      typeof excludeUnsafe !== 'boolean' ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100))) {
    throw new DynamicWorldError(ERR.INVALID_ARGS, 'market takes query, kind, limit (1..100) and excludeUnsafe.');
  }
  const catalog = await loadMarketCatalog({ catalogFile, signal });
  const result = browseMarketCatalog(catalog, { query, kind, limit, excludeUnsafe });
  // Keep read-only discovery compact and avoid turning unverified package
  // names into install commands. A truncated result retains all risk labels.
  let remaining = maxOutputChars;
  let truncated = false;
  const recommendations = [];
  for (const item of result.recommendations) {
    const { packageName, kind, version, displayName, stickyFlags } = item;
    const entry = { packageName, kind, version, displayName, stickyFlags };
    const metadataChars = JSON.stringify(entry).length;
    if (metadataChars > remaining) { truncated = true; break; }
    remaining -= metadataChars;
    const description = typeof item.description === 'string' ? item.description : '';
    entry.description = description.slice(0, remaining);
    remaining -= entry.description.length;
    if (entry.description.length !== description.length) truncated = true;
    recommendations.push(entry);
  }
  return { ...result, recommendations, returned: recommendations.length, truncated };
}

export async function fetchMarketTarball(catalog, options = {}) {
  const pkgName = (options.packageName || '').toString().trim();
  if (!pkgName) {
    const error = new Error('market_fetch requires packageName');
    error.code = 'ERR_MARKET_INVALID_ARGS';
    throw error;
  }
  const meta = catalog.packages?.[pkgName];
  if (!meta) {
    const error = new Error(`Package not found in market catalog: ${pkgName}`);
    error.code = 'ERR_MARKET_NOT_FOUND';
    throw error;
  }
  const stickyFlags = normalizeStickyFlags(catalog.sticky, pkgName, meta);
  if (stickyFlags.some((f) => /unsafe/i.test(f)) && options.allowUnsafe !== true) {
    const error = new Error(`Package ${pkgName} is flagged unsafe (${stickyFlags.join(', ')})`);
    error.code = 'ERR_MARKET_UNSAFE_BLOCKED';
    throw error;
  }
  const stagingDir = options.stagingDir || join(process.cwd(), '.market-staging');
  mkdirSync(stagingDir, { recursive: true });
  const version = meta.version || 'latest';
  const runner = options.runPack;
  if (typeof runner === 'function') {
    const packed = await runner({ pkgName, version, stagingDir, ignoreScripts: true });
    return {
      ok: true,
      packageName: pkgName,
      version,
      stagingDir,
      ignoreScripts: true,
      stickyFlags,
      ...packed,
    };
  }
  const error = new Error('No controlled pack runner configured for offline/isolated staging');
  error.code = 'ERR_MARKET_PACK_UNAVAILABLE';
  throw error;
}
