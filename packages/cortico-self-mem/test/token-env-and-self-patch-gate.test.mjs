import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createCorticoSelfMemFacet } from '../src/cortico-adapter.mjs';
import { SelfMemPersona, createSelfMemBot } from '../src/cortico-bot.mjs';
import { createSelfMemHttpServer } from '../src/http-server.mjs';
import { resolveRemoteMemToken } from '../src/persona-config.mjs';
import { createSelfMemToolkit, createSelfMemToolkitV2 } from '../src/tools.mjs';
import { createCleanup } from './_helpers.mjs';

test('regression: selfMem.tokenEnv resolves Bearer token from process.env when remoteToken is unset', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('selfmem-token-env-');
  const serverDataDir = join(root, 'server-data');
  const botRootDir = join(root, 'bot-root');
  const botDataDir = join(root, 'bot-data');
  mkdirSync(serverDataDir, { recursive: true });
  mkdirSync(botRootDir, { recursive: true });
  mkdirSync(botDataDir, { recursive: true });

  const expectedToken = 'reg-self-mem-bearer-token-alpha';
  const srv = createSelfMemHttpServer({ dataDir: serverDataDir, token: expectedToken, ledgerMode: 'wal' });
  cleanup.defer(async () => { try { await srv.close(); } catch {} });
  const { url } = await srv.listen(0, '127.0.0.1');

  t.mock.property(process, 'env', {
    ...process.env,
    REG_SELF_MEM_TOKEN: expectedToken,
  });

  // Precedence checks for resolveRemoteMemToken
  assert.equal(
    resolveRemoteMemToken({ remoteToken: 'direct-tok', tokenEnv: 'REG_SELF_MEM_TOKEN' }, { secret: () => 'secret-tok' }),
    'direct-tok',
  );
  assert.equal(
    resolveRemoteMemToken({ tokenEnv: 'REG_SELF_MEM_TOKEN' }, { secret: (k) => (k === 'REG_SELF_MEM_TOKEN' ? 'secret-tok' : '') }),
    'secret-tok',
  );
  assert.equal(resolveRemoteMemToken({ tokenEnv: 'REG_SELF_MEM_TOKEN' }, null), expectedToken);
  assert.equal(resolveRemoteMemToken({ tokenEnv: 'UNSET_SELF_MEM_TOKEN' }, null), '');

  const persona = new SelfMemPersona({
    rootDir: botRootDir,
    dataDir: botDataDir,
    config: {
      selfMem: {
        agentId: 'worker-a',
        remoteUrl: url,
        tokenEnv: 'REG_SELF_MEM_TOKEN',
        allowSelfPatch: false,
      },
    },
  });
  cleanup.defer(async () => { try { await persona.dispose(); } catch {} });

  assert.equal(persona.memory.token, expectedToken);
  const health = await persona.memory.health();
  assert.equal(health.ok, true);
  const stats = await persona.memory.stats();
  assert.equal(typeof stats.sourceCount, 'number');
  const segs = await persona.systemSegments({});
  assert.ok(segs.some((s) => s.sourceKey === 'selfMem.canvas'));

  // Missing env token still fails server auth with UNAUTHORIZED
  const unauthBotData = join(root, 'bot-unauth-data');
  mkdirSync(unauthBotData, { recursive: true });
  const unauthPersona = new SelfMemPersona({
    rootDir: botRootDir,
    dataDir: unauthBotData,
    config: {
      selfMem: {
        agentId: 'worker-b',
        remoteUrl: url,
        tokenEnv: 'UNSET_SELF_MEM_TOKEN',
      },
    },
  });
  cleanup.defer(async () => { try { await unauthPersona.dispose(); } catch {} });
  assert.equal(unauthPersona.memory.token, '');
  await assert.rejects(() => unauthPersona.systemSegments({}), { code: 'UNAUTHORIZED' });
});

test('regression: allowSelfPatch: false strips self_memory_patch via config and factory options while default true keeps it', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('selfmem-patch-gate-');
  const botRootDir = join(root, 'bot');
  mkdirSync(botRootDir, { recursive: true });

  // 1. Default factory (allowSelfPatch: true) retains self_memory_patch
  const defaultBot = createSelfMemBot({ getCoreDefaults: () => ({ context: {} }) });
  assert.equal(defaultBot.defaults().selfMem.allowSelfPatch, true);
  assert.equal(defaultBot.describe.tools.some((d) => d.name === 'self_memory_patch'), true);

  const defaultDataDir = join(root, 'data-default');
  mkdirSync(defaultDataDir, { recursive: true });
  const defaultBuilt = defaultBot.build({
    rootDir: botRootDir,
    dataDir: defaultDataDir,
    config: { selfMem: { agentId: 'flagship' } },
  });
  cleanup.defer(async () => { try { await defaultBuilt.persona.dispose(); } catch {} });
  assert.equal(defaultBuilt.persona.allowSelfPatch, true);
  assert.equal(defaultBuilt.persona.tools().some((decl) => decl.name === 'self_memory_patch'), true);

  // 2. Config allowSelfPatch: false strips self_memory_patch in both v1 and v2 tool surfaces
  for (const toolSurface of ['v1', 'v2']) {
    const dataDir = join(root, `data-cfg-false-${toolSurface}`);
    mkdirSync(dataDir, { recursive: true });
    const persona = new SelfMemPersona({
      rootDir: botRootDir,
      dataDir,
      config: {
        selfMem: {
          agentId: `worker-${toolSurface}`,
          allowSelfPatch: false,
          toolSurface,
        },
      },
    });
    cleanup.defer(async () => { try { await persona.dispose(); } catch {} });
    assert.equal(persona.allowSelfPatch, false);
    assert.equal(persona.tools().some((decl) => decl.name === 'self_memory_patch'), false);
    assert.equal(persona.facet.tools.some((decl) => decl.name === 'self_memory_patch'), false);
    await assert.rejects(
      () => persona.facet.toolkit.call('self_memory_patch', {}),
      { code: 'UNKNOWN_TOOL' },
    );
  }

  // 3. Factory option allowSelfPatch: false strips self_memory_patch everywhere
  const restrictedBot = createSelfMemBot({
    allowSelfPatch: false,
    getCoreDefaults: () => ({ context: {} }),
  });
  assert.equal(restrictedBot.defaults().selfMem.allowSelfPatch, false);
  assert.equal(restrictedBot.describe.tools.some((d) => d.name === 'self_memory_patch'), false);

  const factoryDataDir = join(root, 'data-factory-false');
  mkdirSync(factoryDataDir, { recursive: true });
  const restrictedBuilt = restrictedBot.build({
    rootDir: botRootDir,
    dataDir: factoryDataDir,
    config: { selfMem: { agentId: 'worker-factory', allowSelfPatch: true } },
  });
  cleanup.defer(async () => { try { await restrictedBuilt.persona.dispose(); } catch {} });
  assert.equal(restrictedBuilt.persona.allowSelfPatch, false);
  assert.equal(restrictedBuilt.persona.tools().some((decl) => decl.name === 'self_memory_patch'), false);

  // 4. Direct facet and v1/v2 toolkits honor allowSelfPatch: false vs default true
  const dummyMem = { canvasFilename: 'SELF.md' };
  for (const toolSurface of ['v1', 'v2']) {
    const facetRestricted = createCorticoSelfMemFacet({ mem: dummyMem, toolSurface, allowSelfPatch: false });
    assert.equal(facetRestricted.tools.some((d) => d.name === 'self_memory_patch'), false);
    assert.equal(facetRestricted.toolkit.declarations.some((d) => d.name === 'self_memory_patch'), false);

    const facetDefault = createCorticoSelfMemFacet({ mem: dummyMem, toolSurface });
    assert.equal(facetDefault.tools.some((d) => d.name === 'self_memory_patch'), true);
  }

  const tk1Restricted = createSelfMemToolkit(dummyMem, { allowSelfPatch: false });
  const tk2Restricted = createSelfMemToolkitV2(dummyMem, { allowSelfPatch: false });
  assert.equal(tk1Restricted.declarations.some((d) => d.name === 'self_memory_patch'), false);
  assert.equal(tk2Restricted.declarations.some((d) => d.name === 'self_memory_patch'), false);
  await assert.rejects(() => tk1Restricted.call('self_memory_patch', {}), { code: 'UNKNOWN_TOOL' });
  await assert.rejects(() => tk2Restricted.call('self_memory_patch', {}), { code: 'UNKNOWN_TOOL' });

  const tk1Default = createSelfMemToolkit(dummyMem);
  const tk2Default = createSelfMemToolkitV2(dummyMem);
  assert.equal(tk1Default.declarations.some((d) => d.name === 'self_memory_patch'), true);
  assert.equal(tk2Default.declarations.some((d) => d.name === 'self_memory_patch'), true);
});
