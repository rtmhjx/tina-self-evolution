import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TinaMobileWorld } from '../src/world.mjs';
import { isNativeControlPath, nativeControlOperation } from '../src/coodock-native-controls.mjs';
import { LEGACY_WORLD_ID } from '../src/world-identity.mjs';

const TOKEN = 'synthetic-w723-preset-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };

function createMockConsole(t, initialState = {}) {
  const prompts = new Map(
    (initialState.prompts ?? [
      {
        key: 'SEED.md',
        content: '# Tina Seed\n\n核心原则保持不变。\n\n## 运行档位指引\n\n默认基线档位。\n',
        revision: 'rev-seed-1',
      },
      {
        key: 'RUNTIME_PROFILE.md',
        content: '# 运行档位：baseline\n\n默认配置。\n',
        revision: 'rev-prof-1',
      },
    ]).map((p) => [p.key, { ...p }]),
  );
  const worlds = new Map(
    (initialState.worlds ?? [
      { id: 'world.milkcoo_app', label: 'CooDock', status: 'active', visible: true },
      { id: 'world.memory_core', label: 'Memory', status: 'active', visible: true },
      { id: 'world.helper_scaffolding', label: 'Helper', status: 'active', visible: true },
      { id: 'world.experimental_sandbox', label: 'Sandbox', status: 'inactive', visible: true },
      { id: 'world.desktop_telemetry', label: 'Telemetry', status: 'active', visible: true },
    ]).map((w) => [w.id, { ...w }]),
  );
  const calls = [];
  let revCounter = 10;
  let hooks = {};

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    calls.push({ method: req.method, url: req.url, body });

    const reply = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (hooks.onRequest) {
      const handled = hooks.onRequest({ method: req.method, url: req.url, body, calls, reply });
      if (handled) return;
    }

    if (req.method === 'GET' && req.url === '/api/prompts') {
      return reply(200, { prompts: [...prompts.values()] });
    }
    if (req.method === 'GET' && req.url === '/api/worlds') {
      return reply(200, { worlds: [...worlds.values()] });
    }
    if (req.method === 'POST' && req.url === '/api/prompts') {
      const existing = prompts.get(body.key);
      if (existing && body.baseRevision && existing.revision !== body.baseRevision) {
        return reply(409, { error: 'REVISION_CONFLICT' });
      }
      revCounter += 1;
      const next = { key: body.key, content: body.content, revision: `rev-${revCounter}` };
      prompts.set(body.key, next);
      return reply(200, { ok: true, key: next.key, revision: next.revision });
    }
    if (req.method === 'POST' && req.url === '/api/worlds/visibility') {
      const existing = worlds.get(body.id);
      if (!existing) return reply(404, { error: 'WORLD_NOT_FOUND' });
      existing.visible = body.visible;
      return reply(200, { ok: true, id: existing.id, visible: existing.visible });
    }
    if (req.method === 'POST' && req.url === '/api/session/reload-prefix') {
      return reply(200, { ok: true });
    }
    return reply(404, { error: 'MOCK_NOT_FOUND' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(async () => {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      });
      resolve({
        port: server.address().port,
        prompts,
        worlds,
        calls,
        setHooks(next) { hooks = next; },
        snapshotPrompts() { return Object.fromEntries([...prompts.entries()].map(([k, v]) => [k, v.content])); },
        snapshotWorlds() { return Object.fromEntries([...worlds.entries()].map(([k, v]) => [k, v.visible])); },
      });
    });
  });
}

async function startTestWorld(t, cfg = {}, host = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'w723-preset-world-'));
  const warnings = [];
  const world = new TinaMobileWorld({
    botDir: dir,
    dataDir: dir,
    cfg: { host: '127.0.0.1', port: 0, tokenSecret: 'test', ...cfg },
    secret: () => TOKEN,
  });
  await world.start({
    store: { range: () => [], latestCursor: () => 0 },
    pushEvent: () => { throw new Error('Preset routes must not wake a model'); },
    log: { warn: (msg, meta) => warnings.push({ msg, meta }) },
    ...host,
  });
  t.after(async () => {
    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${world.address().port}`;
  const reqJson = async (method, path, body, headers = AUTH) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* leave null */ }
    return { status: res.status, text, json };
  };
  return { dir, world, base, warnings, reqJson };
}

function samplePresetsDoc() {
  return {
    schemaVersion: 1,
    presets: [
      {
        id: 'neon-ultra-thin',
        label: '强模超薄卡（Neon）',
        description: '精简规则并隐藏重型辅助 World。',
        promptOverrides: [
          {
            key: 'SEED.md',
            mode: 'section_replace',
            section: '运行档位指引',
            content: '当前处于强模超薄档（neon-ultra-thin）。先查证再结论。',
          },
          {
            key: 'RUNTIME_PROFILE.md',
            mode: 'replace',
            content: '# 运行档位：neon-ultra-thin\n\n- 提示词密度：极简\n',
          },
        ],
        worldVisibility: {
          'world.milkcoo_app': true,
          'world.memory_core': true,
          'world.helper_scaffolding': false,
          'world.experimental_sandbox': false,
          'world.desktop_telemetry': false,
        },
        expectedBase: {
          requiredPrompts: ['SEED.md'],
          requiredWorlds: ['world.milkcoo_app', 'world.memory_core'],
        },
      },
      {
        id: 'strict-rev-card',
        label: '严格基线测试卡',
        description: '用于验证 expectedBase 失配拦截。',
        promptOverrides: [
          {
            key: 'RUNTIME_PROFILE.md',
            mode: 'replace',
            content: '# 运行档位：strict-rev-card\n',
          },
        ],
        worldVisibility: {
          'world.experimental_sandbox': false,
        },
        expectedBase: {
          requiredPrompts: ['SEED.md'],
          promptRevisions: { 'SEED.md': 'rev-does-not-match' },
        },
      },
    ],
  };
}

test('coodock-native-controls registers 4 /v1/presets* routes and keeps /v1/rescue/* out', () => {
  for (const path of ['/v1/presets', '/v1/presets/preview', '/v1/presets/apply', '/v1/presets/rollback']) {
    assert.equal(isNativeControlPath(path), true, path);
  }
  assert.equal(isNativeControlPath('/v1/rescue/status'), false);
  assert.equal(isNativeControlPath('/v1/rescue/restart-main'), false);
  assert.equal(nativeControlOperation('GET', '/v1/rescue/status', undefined), false);
  assert.equal(nativeControlOperation('POST', '/v1/rescue/restart-main', {}), false);

  // Valid operations
  assert.equal(nativeControlOperation('GET', '/v1/presets', undefined), true);
  assert.equal(nativeControlOperation('POST', '/v1/presets/preview', { id: 'neon-ultra-thin' }), true);
  assert.equal(nativeControlOperation('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' }), true);
  assert.equal(nativeControlOperation('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', dryRun: true }), true);
  assert.equal(nativeControlOperation('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', dryRun: false }), true);
  assert.equal(nativeControlOperation('POST', '/v1/presets/rollback', {}), true);

  // Existing routes remain backward compatible
  assert.equal(nativeControlOperation('GET', '/v1/health', undefined), true);
  assert.equal(nativeControlOperation('POST', '/v1/pet/prefs', { theme: 'dark', sound: false }), true);
  assert.equal(nativeControlOperation('POST', '/v1/desktop/public', { method: 'POST', path: '/api/session/reload-prefix', body: {} }), true);

  // Method rejections (403)
  assert.throws(() => nativeControlOperation('POST', '/v1/presets', {}), (e) => e.status === 403);
  assert.throws(() => nativeControlOperation('GET', '/v1/presets/preview', undefined), (e) => e.status === 403);
  assert.throws(() => nativeControlOperation('GET', '/v1/presets/apply', undefined), (e) => e.status === 403);
  assert.throws(() => nativeControlOperation('DELETE', '/v1/presets/rollback', undefined), (e) => e.status === 403);

  // Query & body rejections (400)
  assert.throws(() => nativeControlOperation('GET', '/v1/presets?foo=1', undefined), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('GET', '/v1/presets', {}), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/preview', {}), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/preview', { id: '../bad' }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/preview', { id: 'a', extra: 1 }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/preview?x=1', { id: 'a' }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/apply', { id: 'a', force: true }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/apply', { id: 'a', force: false }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/apply', { id: 'a', dryRun: 'true' }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/apply', JSON.parse('{"id":"a","__proto__":{"force":true}}')), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/rollback', { force: true }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/rollback', { id: 'a' }), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/rollback', null), (e) => e.status === 400);
  assert.throws(() => nativeControlOperation('POST', '/v1/presets/rollback', []), (e) => e.status === 400);
});

test('all /v1/presets* routes enforce Bearer auth (401) and /v1/rescue/* stays unmounted (404)', async (t) => {
  const { reqJson } = await startTestWorld(t);

  for (const [method, path, body] of [
    ['GET', '/v1/presets', undefined],
    ['POST', '/v1/presets/preview', { id: 'neon-ultra-thin' }],
    ['POST', '/v1/presets/apply', { id: 'neon-ultra-thin', dryRun: true }],
    ['POST', '/v1/presets/rollback', {}],
  ]) {
    const noAuth = await reqJson(method, path, body, {});
    assert.equal(noAuth.status, 401, `${method} ${path} without auth`);
    assert.equal(noAuth.json?.error, 'UNAUTHORIZED');

    const badAuth = await reqJson(method, path, body, { authorization: 'Bearer wrong-token' });
    assert.equal(badAuth.status, 401, `${method} ${path} with wrong auth`);
  }

  // /v1/rescue/* must never be hosted by 7801 world.mjs
  const rescueStatus = await reqJson('GET', '/v1/rescue/status');
  assert.equal(rescueStatus.status, 404);
  const rescueRestart = await reqJson('POST', '/v1/rescue/restart-main', { dryRun: true });
  assert.equal(rescueRestart.status, 404);

  // Unknown subroute and disallowed methods
  assert.equal((await reqJson('GET', '/v1/presets/unknown')).status, 404);
  assert.equal((await reqJson('POST', '/v1/presets', {})).status, 403);
  assert.equal((await reqJson('GET', '/v1/presets/apply')).status, 403);
});

test('graceful degradation when presetsFile is unconfigured, missing, or invalid', async (t) => {
  // 1. Default unconfigured (no presets.json in dataDir)
  const unconf = await startTestWorld(t);
  assert.equal((await unconf.reqJson('GET', '/v1/health')).status, 200);
  const list1 = await unconf.reqJson('GET', '/v1/presets');
  assert.equal(list1.status, 200);
  assert.equal(list1.json.configured, false);
  assert.equal(list1.json.activePresetId, null);
  assert.equal(list1.json.lastSnapshotId, null);
  assert.deepEqual(list1.json.presets, []);
  assert.equal((await unconf.reqJson('POST', '/v1/presets/preview', { id: 'neon-ultra-thin' })).status, 404);
  assert.equal((await unconf.reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' })).status, 404);
  const rb1 = await unconf.reqJson('POST', '/v1/presets/rollback', {});
  assert.equal(rb1.status, 409);
  assert.equal(rb1.json.error, 'NO_SNAPSHOT_TO_ROLLBACK');

  // 2. Explicit missing file
  const missingPath = join(tmpdir(), `w723-missing-${Date.now()}.json`);
  const missing = await startTestWorld(t, { presetsFile: missingPath });
  const list2 = await missing.reqJson('GET', '/v1/presets');
  assert.equal(list2.status, 200);
  assert.equal(list2.json.configured, false);
  assert.deepEqual(list2.json.presets, []);
  assert.equal(list2.text.includes(missingPath), false);

  // 3. Invalid JSON file does not block startup or leak file paths
  const badDir = mkdtempSync(join(tmpdir(), 'w723-bad-presets-'));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  const badPath = join(badDir, 'broken-presets.json');
  writeFileSync(badPath, '{not valid json', 'utf8');
  const invalid = await startTestWorld(t, { presetsFile: badPath });
  const list3 = await invalid.reqJson('GET', '/v1/presets');
  assert.equal(list3.status, 200);
  assert.equal(list3.json.configured, false);
  assert.equal(list3.json.degraded, true);
  assert.equal(list3.json.error, 'PRESETS_FILE_INVALID');
  assert.deepEqual(list3.json.presets, []);
  assert.equal(list3.text.includes(badPath), false);
  assert.equal(JSON.stringify(invalid.warnings).includes(badPath), false);
  assert.equal((await invalid.reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' })).status, 503);

  // 4. Schema-invalid file (empty presets array)
  const emptySchemaPath = join(badDir, 'empty-presets.json');
  writeFileSync(emptySchemaPath, JSON.stringify({ schemaVersion: 1, presets: [] }), 'utf8');
  const invalidSchema = await startTestWorld(t, { presetsFile: emptySchemaPath });
  const list4 = await invalidSchema.reqJson('GET', '/v1/presets');
  assert.equal(list4.status, 200);
  assert.equal(list4.json.degraded, true);
  assert.equal(list4.json.error, 'PRESETS_FILE_INVALID');
});

test('loads presets.json from default dataDir when cfg.presetsFile is omitted', async (t) => {
  const mock = await createMockConsole(t);
  const { dir, reqJson } = await startTestWorld(t, { consolePort: mock.port });
  // Start a second world pointing at the same dataDir after writing default presets.json
  const defaultDir = join(dir, LEGACY_WORLD_ID);
  mkdirSync(defaultDir, { recursive: true });
  writeFileSync(join(defaultDir, 'presets.json'), JSON.stringify(samplePresetsDoc()), 'utf8');

  const w2 = new TinaMobileWorld({
    botDir: dir,
    dataDir: dir,
    cfg: { host: '127.0.0.1', port: 0, consolePort: mock.port, tokenSecret: 'test' },
    secret: () => TOKEN,
  });
  await w2.start({ store: { range: () => [], latestCursor: () => 0 }, pushEvent: () => {} });
  t.after(() => w2.stop());
  const res = await fetch(`http://127.0.0.1:${w2.address().port}/v1/presets`, { headers: AUTH });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.configured, true);
  assert.equal(json.presets.length, 2);
  // Original world started before file existed stays healthy
  assert.equal((await reqJson('GET', '/v1/health')).status, 200);
});

test('full lifecycle: list, preview, validation reject, dryRun apply, real apply + reload-prefix, base mismatch, rollback', async (t) => {
  const mock = await createMockConsole(t);
  const fixtureDir = mkdtempSync(join(tmpdir(), 'w723-fixtures-'));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const presetsFile = join(fixtureDir, 'presets.json');
  writeFileSync(presetsFile, JSON.stringify(samplePresetsDoc()), 'utf8');

  const { reqJson } = await startTestWorld(t, { consolePort: mock.port, presetsFile });
  const initialPrompts = mock.snapshotPrompts();
  const initialWorlds = mock.snapshotWorlds();

  // List
  const list0 = await reqJson('GET', '/v1/presets');
  assert.equal(list0.status, 200);
  assert.equal(list0.json.configured, true);
  assert.equal(list0.json.activePresetId, null);
  assert.equal(list0.json.presets.length, 2);
  assert.equal(list0.text.includes(presetsFile), false);

  // Validation rejects illegal fields & force:true
  assert.equal((await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', force: true })).status, 400);
  assert.equal((await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', force: false })).status, 400);
  assert.equal((await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', extra: 'no' })).status, 400);
  assert.equal((await reqJson('POST', '/v1/presets/preview', { id: 'neon-ultra-thin', dryRun: true })).status, 400);
  assert.equal((await reqJson('POST', '/v1/presets/preview', { id: '../escape' })).status, 400);
  assert.equal((await reqJson('POST', '/v1/presets/rollback', { force: true })).status, 400);

  // Preview (read-only, no mutations, no raw prompt content leaked)
  const preview = await reqJson('POST', '/v1/presets/preview', { id: 'neon-ultra-thin' });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.baseCheck.ok, true);
  assert.equal(preview.json.hasChanges, true);
  assert.equal(preview.json.reloadPrefixNeeded, true);
  assert.equal(preview.text.includes('_nextContent'), false);
  assert.equal(preview.text.includes('核心原则保持不变'), false);
  assert.deepEqual(mock.snapshotPrompts(), initialPrompts);
  assert.deepEqual(mock.snapshotWorlds(), initialWorlds);

  // Base mismatch returns 409 and performs no mutation
  const mismatch = await reqJson('POST', '/v1/presets/apply', { id: 'strict-rev-card' });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.ok, false);
  assert.equal(mismatch.json.applied, false);
  assert.equal(mismatch.json.error, 'EXPECTED_BASE_MISMATCH');
  assert.deepEqual(mock.snapshotPrompts(), initialPrompts);

  // Dry-run apply performs no mutation and leaves snapshotCount at 0
  mock.calls.length = 0;
  const dry = await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin', dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.applied, false);
  assert.equal(dry.json.snapshotId, null);
  assert.equal(dry.json.reloadPrefixCalled, false);
  assert.deepEqual(mock.calls.filter((c) => c.method === 'POST'), []);
  assert.equal((await reqJson('GET', '/v1/presets')).json.snapshotCount, 0);

  // Real apply updates prompts, world visibility, and calls reload-prefix
  mock.calls.length = 0;
  const applied = await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.ok, true);
  assert.equal(applied.json.applied, true);
  assert.equal(applied.json.reloadPrefixCalled, true);
  assert.ok(applied.json.snapshotId);
  assert.deepEqual(
    mock.calls.filter((c) => c.method === 'POST').map((c) => c.url),
    [
      '/api/prompts',
      '/api/prompts',
      '/api/worlds/visibility',
      '/api/worlds/visibility',
      '/api/worlds/visibility',
      '/api/session/reload-prefix',
    ],
  );
  assert.match(mock.prompts.get('SEED.md').content, /核心原则保持不变/);
  assert.match(mock.prompts.get('SEED.md').content, /neon-ultra-thin/);
  assert.equal(mock.worlds.get('world.helper_scaffolding').visible, false);

  const listAfter = await reqJson('GET', '/v1/presets');
  assert.equal(listAfter.json.activePresetId, 'neon-ultra-thin');
  assert.equal(listAfter.json.lastSnapshotId, applied.json.snapshotId);
  assert.equal(listAfter.json.presets.find((p) => p.id === 'neon-ultra-thin').isActive, true);

  // Rollback restores exact baseline prompts and world visibility
  const rb = await reqJson('POST', '/v1/presets/rollback', {});
  assert.equal(rb.status, 200);
  assert.equal(rb.json.ok, true);
  assert.equal(rb.json.reloadPrefixCalled, true);
  assert.deepEqual(mock.snapshotPrompts(), initialPrompts);
  assert.deepEqual(mock.snapshotWorlds(), initialWorlds);

  const listRolledBack = await reqJson('GET', '/v1/presets');
  assert.equal(listRolledBack.json.activePresetId, null);
  assert.equal(listRolledBack.json.lastSnapshotId, null);

  // Second rollback reports NO_SNAPSHOT_TO_ROLLBACK
  const rb2 = await reqJson('POST', '/v1/presets/rollback', {});
  assert.equal(rb2.status, 409);
  assert.equal(rb2.json.ok, false);
  assert.equal(rb2.json.error, 'NO_SNAPSHOT_TO_ROLLBACK');
});

test('mid-flight failure triggers automatic rollback and sanitizes control-plane errors', async (t) => {
  const mock = await createMockConsole(t);
  const fixtureDir = mkdtempSync(join(tmpdir(), 'w723-rollback-'));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const presetsFile = join(fixtureDir, 'presets.json');
  writeFileSync(presetsFile, JSON.stringify(samplePresetsDoc()), 'utf8');

  const { reqJson } = await startTestWorld(t, { consolePort: mock.port, presetsFile });
  const initialPrompts = mock.snapshotPrompts();
  const initialWorlds = mock.snapshotWorlds();

  let failOnce = true;
  mock.setHooks({
    onRequest({ method, url, reply }) {
      if (failOnce && method === 'POST' && url === '/api/worlds/visibility') {
        failOnce = false;
        reply(500, { error: 'internal boom at http://127.0.0.1:9999/secret' });
        return true;
      }
      return false;
    },
  });

  const failed = await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.applied, false);
  assert.equal(failed.json.failedStep, 'set_world_visibility');
  assert.equal(failed.json.error, 'CONTROL_PLANE_HTTP_500');
  assert.equal(failed.json.rollback.attempted, true);
  assert.equal(failed.json.rollback.ok, true);
  assert.equal(failed.json.rollback.reloadPrefixCalled, true);
  assert.equal(failed.json.rollback.restoredPrompts.length, 2);
  assert.equal(failed.text.includes('127.0.0.1'), false);
  assert.equal(failed.text.includes('/secret'), false);
  assert.deepEqual(mock.snapshotPrompts(), initialPrompts);
  assert.deepEqual(mock.snapshotWorlds(), initialWorlds);

  // Unreachable consolePort sanitizes raw fetch errors
  const closedPort = mock.port;
  const badPortWorld = await startTestWorld(t, {
    consolePort: closedPort,
    presetsFile,
    fetchImpl: async () => { throw new Error(`connect ECONNREFUSED 127.0.0.1:${closedPort}`); },
  });
  const unreach = await badPortWorld.reqJson('POST', '/v1/presets/preview', { id: 'neon-ultra-thin' });
  assert.equal(unreach.status, 502);
  assert.equal(unreach.json.error, 'CONTROL_PLANE_ERROR');
  assert.equal(unreach.text.includes('127.0.0.1'), false);
  assert.equal(unreach.text.includes(String(closedPort)), false);
});

test('reload-prefix failure triggers automatic rollback of both prompts and worlds', async (t) => {
  const mock = await createMockConsole(t);
  const fixtureDir = mkdtempSync(join(tmpdir(), 'w723-reload-fail-'));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const presetsFile = join(fixtureDir, 'presets.json');
  writeFileSync(presetsFile, JSON.stringify(samplePresetsDoc()), 'utf8');

  const { reqJson } = await startTestWorld(t, { consolePort: mock.port, presetsFile });
  const initialPrompts = mock.snapshotPrompts();
  const initialWorlds = mock.snapshotWorlds();

  let failFirstReload = true;
  mock.setHooks({
    onRequest({ method, url, reply }) {
      if (failFirstReload && method === 'POST' && url === '/api/session/reload-prefix') {
        failFirstReload = false;
        reply(503, { error: 'reload temporarily unavailable' });
        return true;
      }
      return false;
    },
  });

  const failed = await reqJson('POST', '/v1/presets/apply', { id: 'neon-ultra-thin' });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.applied, false);
  assert.equal(failed.json.failedStep, 'reload_prefix');
  assert.equal(failed.json.error, 'CONTROL_PLANE_HTTP_503');
  assert.equal(failed.json.rollback.attempted, true);
  assert.equal(failed.json.rollback.ok, true);
  assert.equal(failed.json.rollback.reloadPrefixCalled, true);
  assert.equal(failed.json.rollback.restoredPrompts.length, 2);
  assert.equal(failed.json.rollback.restoredWorlds.length, 3);
  assert.deepEqual(mock.snapshotPrompts(), initialPrompts);
  assert.deepEqual(mock.snapshotWorlds(), initialWorlds);
});

test('multi-preset profile switching keeps self-contained fixtures valid through HTTP routes', async (t) => {
  const doc = {
    schemaVersion: 1,
    presets: [
      ...samplePresetsDoc().presets,
      {
        id: 'safe-minimal',
        label: '最小安全排障卡',
        description: '仅保留手机通讯与基础诊断通道。',
        promptOverrides: [
          { key: 'SEED.md', mode: 'section_replace', section: '运行档位指引', content: '当前处于最小安全排障档（safe-minimal）。' },
          { key: 'RUNTIME_PROFILE.md', mode: 'replace', content: '# 运行档位：safe-minimal\n' },
        ],
        worldVisibility: {
          'world.milkcoo_app': true,
          'world.memory_core': true,
          'world.helper_scaffolding': false,
          'world.experimental_sandbox': false,
          'world.desktop_telemetry': false,
        },
        expectedBase: { requiredPrompts: ['SEED.md'], requiredWorlds: ['world.milkcoo_app'] },
      },
    ],
  };
  const mock = await createMockConsole(t);
  const fixtureDir = mkdtempSync(join(tmpdir(), 'w723-multiprofile-'));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const presetsFile = join(fixtureDir, 'presets.json');
  writeFileSync(presetsFile, JSON.stringify(doc), 'utf8');

  const { reqJson } = await startTestWorld(t, { consolePort: mock.port, presetsFile });
  const list = await reqJson('GET', '/v1/presets');
  assert.equal(list.status, 200);
  assert.equal(list.json.configured, true);
  assert.equal(list.json.presets.length, 3);
  const preview = await reqJson('POST', '/v1/presets/preview', { id: 'safe-minimal' });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.baseCheck.ok, true);
});

test('preview, apply and rollback follow the bound Core when its configured port is stale', async t => {
  const obsolete = await createMockConsole(t);
  const current = await createMockConsole(t);
  const fixture = mkdtempSync(join(tmpdir(), 'managed-presets-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const presetsFile = join(fixture, 'presets.json');
  writeFileSync(presetsFile, JSON.stringify(samplePresetsDoc()));
  const { dir, reqJson } = await startTestWorld(t, { presetsFile, consolePort: obsolete.port }, {
    coreApi: () => ({ url: 'http://127.0.0.1:' + current.port, headers: {} }),
  });
  const deployment = createHash('sha256').update(dir).digest('hex');
  current.setHooks({ onRequest({ url, reply }) {
    if (url !== '/api/run/lifecycle') return false;
    reply(200, { deployment, ready: true });
    return true;
  } });
  const before = current.snapshotPrompts();
  const body = { id: 'neon-ultra-thin' };
  assert.equal((await reqJson('POST', '/v1/presets/preview', body)).json.hasChanges, true);
  assert.equal((await reqJson('POST', '/v1/presets/apply', body)).json.applied, true);
  assert.notDeepEqual(current.snapshotPrompts(), before);
  assert.equal((await reqJson('POST', '/v1/presets/rollback', {})).status, 200);
  assert.deepEqual(current.snapshotPrompts(), before);
  assert.equal(obsolete.calls.length, 0);
  assert.ok(current.calls.some(call => call.url === '/api/run/lifecycle'));
});
