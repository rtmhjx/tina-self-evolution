import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorld } from '../src/world.mjs';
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

test('market searches an offline host catalog without installing, registering or hiding flagged results', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-market-api6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'catalog.json');
  const world = createWorld(null, { enabled: true, marketCatalogFile: file });
  t.after(() => world.stop());
  await world.start();
  const [tool] = world.tools();
  assert.ok(tool.parameters.properties.action.enum.includes('market'));
  assert.equal(tool.parameters.properties.query.type, 'string');
  const query = { action: 'market', query: 'reader' };
  const missing = await tool.handler(query);
  assert.equal(missing.failed, true);
  assert.equal(JSON.parse(missing.text).outcome, 'unavailable');

  writeFileSync(file, JSON.stringify({
    schema: 'cortico-ext/1',
    sticky: { 'reader-web': ['sensitive-data'] },
    packages: {
      'reader-web': { kind: 'world', version: '1.0.0' },
      'reader-local': { kind: 'world', version: '2.0.0' },
      'reader-theme': { kind: 'theme', version: '1.1.0' },
      'notes': { kind: 'world', version: '0.1.0' },
    },
  }));
  const hits = JSON.parse(await tool.handler(query));
  assert.deepEqual([hits.phase, hits.outcome], ['completed', 'succeeded']);
  assert.equal(hits.returned, 2);
  assert.deepEqual(hits.recommendations[0].stickyFlags, ['sensitive-data']);
  assert.doesNotMatch(JSON.stringify(hits), /npm pack|npm install/);
  assert.equal(JSON.parse(await tool.handler({ ...query, kind: 'all' })).returned, 3);
  assert.equal(JSON.parse(await tool.handler({ ...query, excludeUnsafe: true })).returned, 1);
  assert.equal(JSON.parse(await tool.handler({ ...query, limit: 1 })).returned, 1);
  assert.equal(JSON.parse((await tool.handler({ ...query, limit: -1 })).text).errorCode, 'ERR_INVALID_ARGS');
  assert.deepEqual(JSON.parse(await tool.handler({ action: 'catalog' })).catalog, []);
  const mount = await tool.handler({ action: 'mount', id: 'reader-local' });
  assert.equal(JSON.parse(mount.text).errorCode, 'ERR_UNKNOWN_WORLD');
});

test('an offline catalog cannot silently switch to the network or outlive its host', async t => {
  assert.throws(() => createWorld(null, { marketCatalogFile: true }), /marketCatalogFile/);
  const dir = mkdtempSync(join(tmpdir(), 'hc-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'market.json');
  writeFileSync(file, JSON.stringify({
    sticky: { fixture: ['sensitive-data'] },
    packages: { fixture: { description: 'x'.repeat(20_000) } },
  }));
  const world = createWorld(null, { marketCatalogFile: file, maxToolOutputChars: 600 });
  await world.start();
  const [tool] = world.tools();
  const args = { action: 'market' };
  const hits = JSON.parse(await tool.handler(args));
  assert.equal(hits.truncated, true);
  assert.ok(hits.recommendations[0].description.length < 600);
  assert.deepEqual(hits.recommendations[0].stickyFlags, ['sensitive-data']);
  const cancelled = await tool.handler(args, { signal: AbortSignal.abort() });
  assert.equal(JSON.parse(cancelled.text).errorCode, 'ERR_MARKET_ABORTED');
  await world.stop();
  const stopped = await tool.handler(args);
  assert.equal(JSON.parse(stopped.text).errorCode, 'ERR_HOST_LEASE_REVOKED');
});
