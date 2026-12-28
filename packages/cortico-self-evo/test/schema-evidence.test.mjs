import assert from 'node:assert/strict';
import test from 'node:test';
import { createSelfEvoHook } from '../src/cortico-shadow-hook.mjs';

test('available schemas alone do not interrupt unrelated work across model tiers', t => {
  const hook = createSelfEvoHook({ mode: 'shadow', dbPath: ':memory:' });
  t.after(() => hook.close());
  const schemas = ['read', 'write', 'edit', 'search', 'run', 'job'].map(s => ({ name: 'workspace_' + s }));
  for (const modelTier of ['weak', 'medium', 'strong']) {
    const outbound = [{ role: 'user', content: '17 乘 23 等于几？只回复数字。' }];
    const ctx = { sessionId: modelTier, modelTier, schemas, outbound, round: 1 };
    const quiet = hook.beforeRequest(ctx);
    assert.equal(quiet.mutated, false);
    assert.strictEqual(quiet.outbound, outbound);
    assert.equal(quiet.route.reflexTokens, 0);
    const recovery = hook.beforeRequest({ ...ctx, round: 2, lastTool: 'workspace_edit', lastErrorCode: 'WORKSPACE_EDIT_NOT_FOUND' });
    assert.ok(recovery.route.selected.some(item => item.channel === 'error'));
    assert.equal(recovery.mutated, false);
  }
});
