import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReflexRouter,
  ReflexStore,
  assembleOutboundWithReflex,
  buildRequestTailOverlay,
  computeBrainFog,
  loadCatalogFile,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const sha256 = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

test('reflex-router enforces strong-clear 0-injection, error-channel L1 rescue, brain-fog escalation, and cross-tool disambiguation', () => {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'test-schema'));
  const router = new ReflexRouter(store);

  // 1) Strong model in clear state -> 0 injection
  const strongClear = router.route({
    modelFamily: 'gpt-4.1',
    modelTier: 'strong',
    wireFormat: 'openai-responses',
    userText: '帮我修改 src/app.mjs 第40行并查一下 world_operator',
    activeTools: ['workspace_read', 'workspace_edit', 'world_operator'],
    allowedTools: ['workspace_read', 'workspace_edit', 'world_operator'],
    ctxRatio: 0.30,
    dupStreak: 0,
    includeGauge: false,
  });
  assert.equal(strongClear.fogState, 'clear');
  assert.equal(strongClear.selected.length, 0);
  assert.equal(strongClear.reflexTokens, 0);
  assert.ok(strongClear.suppressed.some((s) => s.reason === 'strong-clear-zero-gate'));

  // 2) Same strong model hits real ERR_WORLD_NOT_MOUNTED -> instant L1 error rescue
  const strongError = router.route({
    modelFamily: 'gpt-4.1',
    modelTier: 'strong',
    wireFormat: 'openai-responses',
    userText: '调用动态工具',
    lastTool: 'world_operator',
    lastErrorCode: 'ERR_WORLD_NOT_MOUNTED',
    allowedTools: ['world_operator'],
    ctxRatio: 0.35,
  });
  assert.equal(strongError.selected.length, 1);
  assert.equal(strongError.selected[0].reflex.id, 'world-operator-mount-discipline');
  assert.equal(strongError.selected[0].level, 'L1');
  assert.equal(strongError.selected[0].channel, 'error');
  assert.ok(strongError.selected[0].projected.text.includes('mount'));

  // 3) Strong model in high brain fog (ctxRatio=0.94 + dupStreak=2) -> dynamic escalation
  const strongFoggy = router.route({
    modelFamily: 'claude-sonnet-4',
    modelTier: 'strong',
    wireFormat: 'anthropic-messages',
    userText: '继续修测试',
    lastTool: 'workspace_edit',
    allowedTools: ['workspace_read', 'workspace_edit'],
    ctxRatio: 0.94,
    dupStreak: 2,
  });
  assert.equal(strongFoggy.fogState, 'foggy');
  assert.ok(strongFoggy.brainFog > 10);
  assert.ok(strongFoggy.selected.length >= 1);

  // 4) Built-in read_file vs workspace_read collision triggers disambiguation card
  const readCollision = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    userText: '用 read_file 读文件后直接改',
    lastTool: 'workspace_edit',
    badSmells: ['tool_param_collision'],
    activeTools: ['read_file', 'workspace_read', 'workspace_edit'],
    allowedTools: ['read_file', 'workspace_read', 'workspace_edit'],
    ctxRatio: 0.40,
  });
  assert.ok(readCollision.selected.some((s) => s.reflex.id === 'builtin-vs-workspace-read-guard'));

  // 5) Cross-platform directory path glob matching triggers workspace-search-scope-guard on Windows & POSIX roots
  const winRootScan = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    userText: 'search files',
    activeTools: ['workspace_search'],
    allowedTools: ['workspace_search'],
    targetPaths: ['C:\\Users\\'],
  });
  assert.ok(winRootScan.selected.some((s) => s.reflex.id === 'workspace-search-scope-guard'));

  // 6) Casual chat & anti-trigger suppress completely
  const chat = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    channel: 'casual-chat',
    userText: '今天天气不错，给我讲个笑话',
    activeTools: ['workspace_edit'],
    includeGauge: false,
  });
  assert.equal(chat.selected.length, 0);
  assert.equal(chat.reflexTokens, 0);

  store.close();
});

test('reflex-router pure outbound requestTail overlay preserves SessionLog, system[0], and Cortico ContextRecord prefix hashes', () => {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'test-schema'));
  const router = new ReflexRouter(store);

  const route = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    userText: '编辑 src/index.mjs',
    lastTool: 'workspace_edit',
    lastErrorCode: 'WORKSPACE_EDIT_ANCHOR_MISMATCH',
    allowedTools: ['workspace_read', 'workspace_edit'],
    includeGauge: true,
    round: 4,
    maxRounds: 30,
  });

  const simpleSession = [
    { role: 'system', content: 'STATIC_SYSTEM_PROMPT' },
    { role: 'user', content: '编辑 src/index.mjs' },
  ];
  const beforeSimple = sha256(simpleSession);
  const simpleOut = assembleOutboundWithReflex(simpleSession, route);
  assert.equal(sha256(simpleSession), beforeSimple);
  assert.equal(simpleOut[0].content, 'STATIC_SYSTEM_PROMPT');
  assert.ok(simpleOut[1].content.includes('[Reflex:workspace-edit-anchor-refresh/'));
  assert.ok(simpleOut[1].content.includes('<!-- gauge:'));

  const corticoSession = [
    { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SYS' }] }, context: {} },
    { version: 2, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do task' }] }, context: {} },
    { version: 2, item: { type: 'function_call', call_id: 'c1', name: 'workspace_edit', arguments: '{}' }, context: {} },
    { version: 2, item: { type: 'function_call_output', call_id: 'c1', output: '[tool failed] WORKSPACE_EDIT_ANCHOR_MISMATCH: ...' }, context: {} },
  ];
  const beforeCortico = sha256(corticoSession);
  const overlay = buildRequestTailOverlay(corticoSession, route);
  assert.equal(sha256(corticoSession), beforeCortico);
  assert.equal(overlay.mutated, true);
  assert.equal(overlay.outboundPrefixBeforeLastHash, overlay.prefixBeforeLastHash);
  assert.ok(overlay.outbound[3].item.output.includes('WORKSPACE_EDIT_ANCHOR_MISMATCH'));
  assert.ok(overlay.outbound[3].item.output.includes('[Reflex:workspace-edit-anchor-refresh/'));

  const assistantEnd = [
    { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SYS' }] }, context: {} },
    { version: 2, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }, context: {} },
  ];
  const overlayAst = buildRequestTailOverlay(assistantEnd, route);
  assert.equal(overlayAst.outbound.length, 3);
  assert.equal(overlayAst.outbound[2].item.role, 'user');
  assert.equal(overlayAst.outbound[2].context.ephemeral, true);
  assert.equal(sha256(assistantEnd[1]), sha256(overlayAst.outbound[1]));

  store.close();
});

test('reflex-router steady-state hot-path latency achieves p95 < 2.0ms over 1000 mixed route calls', () => {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'test-schema'));
  const router = new ReflexRouter(store);

  // Explicit JIT warmup before steady-state measurement
  router.warmup(200);

  const latencies = [];
  for (let i = 0; i < 1000; i++) {
    const r = router.route({
      modelFamily: i % 3 === 0 ? 'gpt-4.1' : 'deepseek-flash',
      modelTier: i % 3 === 0 ? 'strong' : 'weak',
      wireFormat: i % 3 === 0 ? 'openai-responses' : 'openai-json',
      userText: '编辑 src/index.mjs 锚点并运行测试',
      lastTool: i % 2 === 0 ? 'workspace_edit' : 'workspace_job',
      lastErrorCode: i % 10 === 0 ? 'WORKSPACE_CONFLICT' : null,
      allowedTools: ['workspace_read', 'workspace_edit', 'workspace_job'],
      ctxRatio: 0.65,
    });
    latencies.push(r.latencyMs);
  }
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  assert.ok(p95 < 2.0, `expected router p95 < 2ms, got p50=${p50}ms p95=${p95}ms`);

  const fog = computeBrainFog({ ctxRatio: 1.0, matchedError: false, dupStreak: 1 });
  assert.equal(fog.fogState, 'foggy');
  store.close();
});
