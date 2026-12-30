import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSelfEvoHook } from '../src/index.mjs';

const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-hook-'));
const sha256 = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('cortico-shadow-hook off mode performs zero mutation and zero writes', () => {
  const telPath = join(TEST_TMP, 'off-telemetry.jsonl');
  const hook = createSelfEvoHook({ mode: 'off', telemetryPath: telPath });
  const outbound = [{ role: 'system', content: 'SYS' }, { role: 'user', content: '修改文件' }];
  const hashBefore = sha256(outbound);

  const res = hook.beforeRequest({
    outbound,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    activeTools: ['workspace_edit'],
  });
  assert.equal(res.mode, 'off');
  assert.equal(res.outbound, outbound);
  assert.equal(res.mutated, false);
  assert.equal(res.tailText, '');
  assert.equal(sha256(outbound), hashBefore);
  assert.equal(existsSync(telPath), false);
  hook.close();
});

test('cortico-shadow-hook shadow mode NEVER mutates outbound, logs structured telemetry, and updates shadow stats', () => {
  const dbPath = join(TEST_TMP, 'shadow.sqlite');
  const telPath = join(TEST_TMP, 'shadow-telemetry.jsonl');
  const hook = createSelfEvoHook({ mode: 'shadow', dbPath, telemetryPath: telPath });

  const outbound = [
    { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'STATIC_SYS' }] }, context: {} },
    { version: 2, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '用 world_operator 挂载可选 World' }] }, context: {} },
  ];
  const hashBefore = sha256(outbound);

  const res = hook.beforeRequest({
    outbound,
    sessionId: 'sess-shadow-1',
    spec: { model: 'deepseek-flash', contextWindow: 128_000 },
    activeTools: ['world_operator'],
    estTokens: 45_000,
    round: 3,
  });

  assert.equal(res.mode, 'shadow');
  assert.equal(res.mutated, false);
  assert.equal(res.outbound, outbound);
  assert.equal(sha256(outbound), hashBefore);
  assert.equal(res.tailText, '');

  const afterRes = hook.afterTool({
    sessionId: 'sess-shadow-1',
    tool: 'world_operator',
    args: { action: 'call', id: 'search', tool: 'web_search', args: { q: 'test' } },
    receipt: '{"ok":false,"errorCode":"ERR_WORLD_NOT_MOUNTED","message":"not mounted"}',
    failed: true,
  });
  assert.equal(afterRes.ok, true);
  assert.equal(afterRes.errCode, 'ERR_WORLD_NOT_MOUNTED');

  const res2 = hook.beforeRequest({
    outbound,
    sessionId: 'sess-shadow-1',
    spec: { model: 'deepseek-flash', contextWindow: 128_000 },
    activeTools: ['world_operator'],
    estTokens: 50_000,
    round: 4,
  });
  assert.equal(res2.outbound, outbound);
  assert.equal(res2.mutated, false);
  assert.equal(sha256(outbound), hashBefore);
  assert.ok(res2.route.selected.some((s) => s.level === 'L1' && s.matchedError === 'ERR_WORLD_NOT_MOUNTED'));

  const lines = readFileSync(telPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.ok(lines.some((l) => l.mode === 'shadow'));
  assert.equal(hook.getStats().observedRetries, 0);
  assert.equal(hook.getStats().failOpenErrors, 0);

  hook.close();
});

test('cortico-shadow-hook active mode attaches transient tail only on cloned outbound and supports extraCatalogPaths', () => {
  const dbPath = join(TEST_TMP, 'active.sqlite');
  const telPath = join(TEST_TMP, 'active-telemetry.jsonl');
  const extraPath = join(TEST_TMP, 'hook-extra.json');
  writeFileSync(extraPath, JSON.stringify([
    {
      id: 'extra-custom-guard',
      stage: 'caution',
      worldId: 'custom-world',
      triggers: { tools: ['custom_tool'], intentKeywords: ['custom_tool'] },
      L3: 'custom_tool 仅作测试护栏。',
      L2: 'custom_tool 护栏。',
    },
  ]), 'utf8');

  const hook = createSelfEvoHook({
    mode: 'active',
    dbPath,
    telemetryPath: telPath,
    extraCatalogPaths: [extraPath],
  });

  const sessionRecords = [
    { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SYS_PREFIX' }] }, context: {} },
    { version: 2, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '编辑文件锚点' }] }, context: {} },
  ];
  const sessionBefore = sha256(sessionRecords);
  const sysBefore = sha256(sessionRecords[0]);

  const args = { path: 'a.mjs', edits: [{ at: '1:aa', new: 'x' }] };
  hook.afterTool({ sessionId: 'sess-active-1', tool: 'workspace_edit', args,
    receipt: '[tool failed] WORKSPACE_CONFLICT: stale', failed: true });
  const res = hook.beforeRequest({
    outbound: sessionRecords,
    sessionId: 'sess-active-1',
    spec: { model: 'deepseek-flash', contextWindow: 128_000 },
    activeTools: ['workspace_edit', 'workspace_read'],
    estTokens: 20_000,
    round: 1,
  });

  assert.equal(res.mode, 'active');
  assert.equal(res.mutated, true);
  assert.notEqual(res.outbound, sessionRecords);
  assert.equal(sha256(sessionRecords), sessionBefore);
  assert.equal(sha256(res.outbound[0]), sysBefore);
  assert.equal(res.outboundPrefixBeforeLastHash, res.prefixBeforeLastHash);
  assert.ok(res.outbound[1].item.content.some((p) => p.text.includes('workspace-edit-anchor-refresh')));

  hook.afterTool({
    sessionId: 'sess-active-1',
    tool: 'workspace_edit',
    args: { path: 'a.mjs', edits: [{ at: '1:aa', new: 'x' }] },
    receipt: '{"ok":true}',
    failed: false,
  });
  const mastery = hook.getStore().getMastery('deepseek-flash', 'workspace-edit-anchor-refresh');
  assert.equal(mastery.exposures, 1);
  assert.equal(mastery.injectedTurns, 1);
  assert.ok(hook.getStore().getReflex('extra-custom-guard'));
  hook.close();
});

test('cortico-shadow-hook is strictly fail-open on internal errors and bad paths', () => {
  const errorsCaught = [];
  const missingCatalog = join(TEST_TMP, 'nonexistent', 'missing-catalog.json');
  const hook1 = createSelfEvoHook({
    mode: 'active',
    catalogPath: missingCatalog,
    onError: (err, phase) => errorsCaught.push({ err, phase }),
  });

  const outbound = [{ role: 'user', content: 'hello' }];
  const r1 = hook1.beforeRequest({ outbound });
  assert.equal(r1.outbound, outbound);
  assert.equal(r1.mutated, false);
  assert.ok(r1.error);
  assert.equal(hook1.getStats().failOpenErrors, 1);
  assert.equal(errorsCaught.length, 1);
  hook1.close();

  const hook2 = createSelfEvoHook({
    mode: 'shadow',
    _faultBeforeRequest: () => { throw new Error('simulated router crash'); },
    _faultAfterTool: () => { throw new Error('simulated store crash'); },
  });
  const r2 = hook2.beforeRequest({ outbound });
  assert.equal(r2.outbound, outbound);
  assert.equal(r2.mutated, false);
  assert.match(r2.error, /simulated router crash/);

  const a2 = hook2.afterTool({ tool: 'workspace_run', receipt: 'ok' });
  assert.equal(a2.ok, false);
  assert.match(a2.error, /simulated store crash/);
  assert.equal(hook2.getStats().failOpenErrors, 2);
  hook2.close();
});

test('local review shares card and token budgets, leaves an unsent comparison uncharged and rejects stale reservations', () => {
  const opts = { mode: 'active', dbPath: join(TEST_TMP, 'advice.db'), maxCardsPerRound: 1, maxTokensPerSession: 12 };
  const hook = createSelfEvoHook(opts);
  const next = (ctx = {}) => hook.beforeRequest({
    outbound: [{ role: 'user', content: 'hello' }], activeTools: [], sessionId: 'sample',
    modelFamily: 'sample', ...ctx,
  });
  try {
    let committed = 0;
    const record = () => { committed++; return true; };
    const first = next();
    assert.equal(first.admit('x'.repeat(200), record), false);
    assert.equal(first.admit('test', record, false), true);
    assert.equal(first.admit('test', () => false), false);
    assert.equal(first.admit('test', record), true);
    assert.equal(first.admit('test', record), false);
    const second = next();
    assert.ok(second.route.sessionTokensUsed > 0 && second.route.sessionTokensUsed < 12);
    const third = next({ maxTokensPerSession: 0 });
    assert.equal(second.admit('test', record), false);
    assert.equal(third.admit('test', record), false);
    assert.equal(next({ maxCardsPerRound: 0 }).admit('test', record), false);
    assert.equal(committed, 2);
  } finally { hook.close(); }
});
