import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  createWorktree,
  diffWorktree,
  listWorktrees,
  removeWorktree,
} from '../src/index.mjs';
import { createCleanup, initTempGitRepo } from './_helpers.mjs';

test('worktree creates isolated branches for two workers, edits concurrently without conflict, diffs, and cleans up', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-worktree-');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  initTempGitRepo(repoDir);

  const wtA = createWorktree({ worker: 'worker-a', repo: repoDir });
  const wtB = createWorktree({ worker: 'worker-b', repo: repoDir });
  assert.equal(wtA.created, true);
  assert.equal(wtB.created, true);
  assert.equal(wtA.branch, 'swarm/worker-a');
  assert.equal(wtB.branch, 'swarm/worker-b');
  assert.equal(existsSync(wtA.worktreePath), true);
  assert.equal(existsSync(wtB.worktreePath), true);

  const listed = listWorktrees({ repo: repoDir });
  assert.equal(listed.worktrees.length, 2);

  // Concurrent non-conflicting modifications across two worktrees
  await Promise.all([
    Promise.resolve().then(() => {
      mkdirSync(join(wtA.worktreePath, 'src'), { recursive: true });
      writeFileSync(join(wtA.worktreePath, 'src', 'mod-a.mjs'), 'export const a = 42;\n', 'utf8');
      execFileSync('git', ['-C', wtA.worktreePath, 'add', 'src/mod-a.mjs'], { windowsHide: true });
      execFileSync(
        'git',
        ['-C', wtA.worktreePath, '-c', 'user.name=swarm', '-c', 'user.email=swarm@localhost', 'commit', '-m', 'worker-a add mod-a'],
        { windowsHide: true },
      );
    }),
    Promise.resolve().then(() => {
      mkdirSync(join(wtB.worktreePath, 'src'), { recursive: true });
      writeFileSync(join(wtB.worktreePath, 'src', 'mod-b.mjs'), 'export const b = 99;\n', 'utf8');
      writeFileSync(join(wtB.worktreePath, 'README.md'), '# Demo Repo\nUpdated by worker-b\n', 'utf8');
    }),
  ]);

  // Main repo remains completely untouched
  assert.equal(existsSync(join(repoDir, 'src', 'mod-a.mjs')), false);
  assert.equal(existsSync(join(repoDir, 'src', 'mod-b.mjs')), false);
  assert.equal(readFileSync(join(repoDir, 'README.md'), 'utf8'), '# Demo Repo\n');

  const diffAll = diffWorktree({ repo: repoDir });
  assert.equal(diffAll.count, 2);
  const reportA = diffAll.reports.find((r) => r.worker === 'worker-a');
  const reportB = diffAll.reports.find((r) => r.worker === 'worker-b');
  assert.match(reportA.branchDiffStat, /src\/mod-a\.mjs/);
  assert.match(reportB.workingDiffStat, /README\.md/);
  assert.deepEqual(reportB.untrackedFiles, ['src/mod-b.mjs']);

  const rmA = removeWorktree({ worker: 'worker-a', repo: repoDir });
  const rmB = removeWorktree({ worker: 'worker-b', repo: repoDir });
  assert.equal(rmA.removedWorktree, true);
  assert.equal(rmA.deletedBranch, true);
  assert.equal(rmB.removedWorktree, true);
  assert.equal(rmB.deletedBranch, true);
  assert.equal(listWorktrees({ repo: repoDir }).worktrees.length, 0);

  // Security & validation guardrails
  assert.throws(() => createWorktree({ worker: '../escape', repo: repoDir }), { code: 'INVALID_WORKER_ID' });
  assert.throws(() => diffWorktree({ worker: 'missing-worker', repo: repoDir }), { code: 'WORKTREE_NOT_FOUND' });
});
