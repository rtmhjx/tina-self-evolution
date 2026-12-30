import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_ERROR_CODES_BY_WORLD,
  BUILTIN_TOOL_OWNERS,
  BUILTIN_TOOL_SCHEMAS,
  ReflexRouter,
  ReflexStore,
  createSelfEvoHook,
  lintCatalogFile,
  loadCatalogFile,
  loadGroundTruthContracts,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-hc-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('regression: world_hot_change builtin contract lookup and schema-lint pass with 0 errors and 0 warnings', async () => {
  assert.equal(BUILTIN_TOOL_OWNERS.world_hot_change, 'hot-change');
  const schema = BUILTIN_TOOL_SCHEMAS.find((item) => item.name === 'world_hot_change');
  assert.ok(schema, 'world_hot_change schema must exist in BUILTIN_TOOL_SCHEMAS');
  assert.deepEqual(
    schema.parameters.properties.action.enum,
    ['catalog', 'market', 'mount', 'call', 'exec', 'unmount', 'status'],
  );
  const fields = schema.parameters.properties;
  assert.equal(fields.hold.type, 'boolean');
  assert.equal(fields.holdMaxMs.minimum, 1);
  assert.equal(fields.query.type, 'string');
  assert.ok(BUILTIN_ERROR_CODES_BY_WORLD['hot-change'] instanceof Set);
  assert.ok(BUILTIN_ERROR_CODES_BY_WORLD['hot-change'].has('ERR_WORLD_NOT_MOUNTED'));
  assert.ok(BUILTIN_ERROR_CODES_BY_WORLD['hot-change'].has('ERR_UNKNOWN_WORLD'));

  const contracts = await loadGroundTruthContracts();
  assert.equal(contracts.tools.has('world_hot_change'), true);
  assert.equal(contracts.toolOwnerWorld.get('world_hot_change'), 'hot-change');
  assert.equal(contracts.errorCodesByWorld['hot-change']?.has('ERR_WORLD_NOT_MOUNTED'), true);

  const lintResult = await lintCatalogFile(CATALOG_PATH);
  assert.equal(lintResult.ok, true, JSON.stringify(lintResult.errors));
  assert.equal(lintResult.errorCount, 0, JSON.stringify(lintResult.errors));
  assert.equal(lintResult.warningCount, 0, JSON.stringify(lintResult.warnings));
});

test('regression: world_hot_change triggers world-operator-mount-discipline without world_operator', () => {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'hc-contract-test'));
  const router = new ReflexRouter(store);

  // 1. Schema visibility and intent alone do not establish an error
  const weakRoute = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-responses',
    userText: '请使用 world_hot_change 挂载动态 World 工具',
    activeTools: ['world_hot_change'],
    allowedTools: ['world_hot_change'],
    ctxRatio: 0.45,
  });
  assert.equal(weakRoute.tailText, '');
  assert.equal(
    weakRoute.suppressed.some((item) => item.id === 'world-operator-mount-discipline' && item.reason === 'tool-not-allowed'),
    false,
  );

  // 2. Strong model hitting ERR_WORLD_NOT_MOUNTED on world_hot_change triggers L1 error rescue
  const errorRoute = router.route({
    modelFamily: 'gpt-4.1',
    modelTier: 'strong',
    wireFormat: 'openai-responses',
    userText: '调用动态算子',
    lastTool: 'world_hot_change',
    lastErrorCode: 'ERR_WORLD_NOT_MOUNTED',
    activeTools: ['world_hot_change'],
    allowedTools: ['world_hot_change'],
    ctxRatio: 0.30,
  });
  assert.equal(errorRoute.selected.length, 1);
  assert.equal(errorRoute.selected[0].reflex.id, 'world-operator-mount-discipline');
  assert.equal(errorRoute.selected[0].level, 'L1');
  assert.equal(errorRoute.selected[0].channel, 'error');
  assert.ok(errorRoute.selected[0].projected.text.includes('mount'));
  store.close();

  // 3. Real SelfEvoHook active mode reproduces ERR_WORLD_NOT_MOUNTED rescue for world_hot_change
  const hook = createSelfEvoHook({
    mode: 'active',
    dbPath: join(TEST_TMP, 'hc-hook.sqlite'),
    telemetryPath: join(TEST_TMP, 'hc-telemetry.jsonl'),
  });
  const afterRes = hook.afterTool({
    sessionId: 'sess-hc-1',
    tool: 'world_hot_change',
    args: { action: 'call', id: 'dyn-math', tool: 'dyn_sum', args: {} },
    receipt: '{"ok":false,"errorCode":"ERR_WORLD_NOT_MOUNTED","message":"world not mounted"}',
    failed: true,
  });
  assert.equal(afterRes.ok, true);
  assert.equal(afterRes.errCode, 'ERR_WORLD_NOT_MOUNTED');

  const outbound = [
    { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'STATIC_SYS' }] }, context: {} },
    { version: 2, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续调用动态工具' }] }, context: {} },
  ];
  const beforeRes = hook.beforeRequest({
    outbound,
    sessionId: 'sess-hc-1',
    spec: { model: 'gpt-4.1', contextWindow: 200_000 },
    activeTools: ['world_hot_change'],
    estTokens: 20_000,
    round: 2,
  });
  assert.equal(beforeRes.mutated, true);
  assert.ok(beforeRes.tailText.includes('world-operator-mount-discipline'));
  hook.close();
});
