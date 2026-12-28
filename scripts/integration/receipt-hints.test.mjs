import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { workspaceWrite } from '../../packages/cortico-world-self-evolution/src/tools/edit.mjs';
import { workspaceRun } from '../../packages/cortico-world-self-evolution/src/tools/run.mjs';
import { workspaceJob } from '../../packages/cortico-world-self-evolution/src/tools/job.mjs';
import { failedTailHint, shellFailureAdvice } from '../../packages/cortico-world-self-evolution/src/io/run-hints.mjs';
import { routeAdvice } from '../../packages/cortico-world-step45-advisory/src/core.mjs';

test('a failed write gives a field correction and a Step 4 category without copying the payload', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'receipt-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  await assert.rejects(workspaceWrite({ path: 'example.txt', body: 'fixture-payload' }, { rootDir }), err => {
    assert.match(err.message, /body.*text/);
    assert.ok(!err.message.includes('fixture-payload'));
    assert.equal(routeAdvice([{ tool: 'workspace_write', error: err.message }]).action, 'check-schema');
    return true;
  });
  assert.deepEqual(await readdir(rootDir), []);
});

test('wait hints agree between run and job without executing the request', async () => {
  const ctx = { jobManager: {}, sessionManager: { hasTarget: () => false } };
  await assert.rejects(workspaceRun({ script: 'echo sample', wait: 15000 }, ctx), /"wait":15/);
  await assert.rejects(workspaceJob({ id: 'j1-test', action: 'wait', wait: 15000 }, ctx), /"wait":15/);
});

test('failure advice uses the final diagnostic without replaying shell input', () => {
  const failed = { exitCode: 127, output: 'bash: line 2: example: command not found', script: 'example fixture-payload' };
  const hint = shellFailureAdvice(failed);
  assert.match(hint, /E_SH_COMMAND_NOT_FOUND/);
  assert.ok(!hint.includes('fixture-payload'));
  assert.equal(shellFailureAdvice({ ...failed, exitCode: 0 }), '');
  const output = 'x'.repeat(600) + '\nTraceback (most recent call last):\nModuleNotFoundError: fixture';
  assert.match(failedTailHint({ exitCode: 1, output }), /E_RUN_IMPORT/);
  assert.equal(failedTailHint({ exitCode: 0, output }), '');
});
