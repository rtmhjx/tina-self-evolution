import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { browseMarketCatalog, fetchMarketTarball, loadMarketCatalog } from '../src/market.mjs';

test('market catalog parse, sticky propagation, unsafe filter & recommendations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-market-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalogPath = join(dir, 'catalog.json');
  writeFileSync(catalogPath, JSON.stringify({
    schema: 'cortico-ext/1',
    sticky: {
      'evil-world': ['unsafe', 'injection-risk'],
      'warn-world': ['sensitive-data'],
    },
    packages: {
      'good-world': { kind: 'world', version: '1.2.0', displayName: 'Good World', description: 'search helper', keywords: ['search'] },
      'warn-world': { kind: 'world', version: '0.9.0', displayName: 'Warn World', description: 'search notes', keywords: ['search'] },
      'evil-world': { kind: 'world', version: '0.1.0', displayName: 'Evil World', description: 'search exploit', keywords: ['search'] },
      'theme-pack': { kind: 'theme', version: '1.0.0', displayName: 'Theme', description: 'ui theme' },
    },
  }));

  const catalog = await loadMarketCatalog({ catalogFile: catalogPath });
  assert.equal(catalog.schema, 'cortico-ext/1');

  const filtered = browseMarketCatalog(catalog, { query: 'search' });
  assert.equal(filtered.skippedUnsafe, 2);
  assert.equal(filtered.returned, 1);
  const allRecs = browseMarketCatalog(catalog, { query: 'search', excludeUnsafe: false });
  const warnItem = allRecs.recommendations.find((r) => r.packageName === 'warn-world');
  assert.ok(warnItem, 'warn-world should be returned when excludeUnsafe=false');
  assert.deepEqual(warnItem.stickyFlags, ['sensitive-data']);
  assert.match(warnItem.safeFetchCommand, /--ignore-scripts/);

  const withUnsafe = browseMarketCatalog(catalog, { query: 'search', excludeUnsafe: false });
  assert.equal(withUnsafe.returned, 3);

  await assert.rejects(
    () => fetchMarketTarball(catalog, { packageName: 'evil-world', stagingDir: dir }),
    (err) => err.code === 'ERR_MARKET_UNSAFE_BLOCKED',
  );

  const packed = await fetchMarketTarball(catalog, {
    packageName: 'good-world',
    stagingDir: dir,
    runPack: async ({ pkgName, version }) => ({ tarball: `${pkgName}-${version}.tgz` }),
  });
  assert.equal(packed.ok, true);
  assert.equal(packed.ignoreScripts, true);
});

test('market catalog invalid URL and timeout handling', async () => {
  await assert.rejects(
    () => loadMarketCatalog({ catalogUrl: 'ftp://example.com/catalog.json' }),
    (err) => err.code === 'ERR_MARKET_INVALID_URL',
  );
  await assert.rejects(
    () => loadMarketCatalog({
      catalogUrl: 'https://example.com/catalog.json',
      timeoutMs: 20,
      fetchImpl: () => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 100)),
    }),
    (err) => err.code === 'ERR_MARKET_TIMEOUT',
  );
});
