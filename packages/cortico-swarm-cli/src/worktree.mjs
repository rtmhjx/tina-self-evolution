import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertValidWorkerId, RM_RETRY_OPTS, swarmError } from './platform.mjs';

function runGit(repoDir, args, { allowFail = false } = {}) {
  try {
    const stdout = execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout: stdout.trimEnd(), stderr: '' };
  } catch (err) {
    if (allowFail) {
      return {
        ok: false,
        status: err.status ?? 1,
        stdout: String(err.stdout ?? '').trimEnd(),
        stderr: String(err.stderr ?? err.message ?? '').trimEnd(),
      };
    }
    throw swarmError(
      'GIT_ERROR',
      `git -C "${repoDir}" ${args.join(' ')} failed: ${String(err.stderr || err.message || '').trim()}`,
    );
  }
}

export function resolveRepoRoot(repoPath = process.cwd()) {
  const candidate = resolve(repoPath);
  const res = runGit(candidate, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!res.ok || !res.stdout) {
    throw swarmError('NOT_A_GIT_REPO', `Not a git repository: ${candidate}`);
  }
  return resolve(res.stdout.trim());
}

export function worktreePathFor(repoRoot, workerId) {
  const cleanId = assertValidWorkerId(workerId);
  return join(repoRoot, '.cortico-swarm', 'worktrees', cleanId);
}

export function branchNameFor(workerId) {
  const cleanId = assertValidWorkerId(workerId);
  return `swarm/${cleanId}`;
}

function parsePorcelainWorktrees(stdout) {
  const entries = [];
  let current = null;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: resolve(line.slice('worktree '.length)) };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      else if (line === 'bare') current.bare = true;
      else if (line === 'detached') current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Create (or reuse) an isolated git worktree for a worker under .cortico-swarm/worktrees/<worker>.
 *
 * @param {{ worker: string, repo?: string, baseRef?: string }} options
 */
export function createWorktree({ worker, repo = process.cwd(), baseRef = 'HEAD' }) {
  const workerId = assertValidWorkerId(worker);
  const repoRoot = resolveRepoRoot(repo);

  const headCheck = runGit(repoRoot, ['rev-parse', '--verify', baseRef], { allowFail: true });
  if (!headCheck.ok) {
    throw swarmError(
      'GIT_EMPTY_REPO',
      `Repository at ${repoRoot} has no valid commit for "${baseRef}"; create an initial commit first.`,
    );
  }
  const baseCommit = headCheck.stdout.trim();
  const targetPath = worktreePathFor(repoRoot, workerId);
  const branch = branchNameFor(workerId);

  const existing = parsePorcelainWorktrees(runGit(repoRoot, ['worktree', 'list', '--porcelain']).stdout);
  const found = existing.find((w) => w.path === resolve(targetPath));
  if (found && existsSync(targetPath)) {
    return {
      ok: true,
      created: false,
      reused: true,
      worker: workerId,
      repoRoot,
      worktreePath: targetPath,
      branch: found.branch || branch,
      baseCommit,
    };
  }

  mkdirSync(join(repoRoot, '.cortico-swarm', 'worktrees'), { recursive: true });
  const branchExists = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).ok;

  if (branchExists) {
    runGit(repoRoot, ['worktree', 'add', targetPath, branch]);
  } else {
    runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseCommit]);
  }

  return {
    ok: true,
    created: true,
    reused: false,
    worker: workerId,
    repoRoot,
    worktreePath: targetPath,
    branch,
    baseCommit,
  };
}

/**
 * List active swarm worktrees under <repo>/.cortico-swarm/worktrees.
 *
 * @param {{ repo?: string }} [options]
 */
export function listWorktrees({ repo = process.cwd() } = {}) {
  const repoRoot = resolveRepoRoot(repo);
  const prefix = resolve(join(repoRoot, '.cortico-swarm', 'worktrees'));
  const all = parsePorcelainWorktrees(runGit(repoRoot, ['worktree', 'list', '--porcelain']).stdout);
  const worktrees = all
    .filter((entry) => entry.path.startsWith(prefix))
    .map((entry) => ({
      worker: entry.path.slice(prefix.length).replace(/^[\\/]+/, ''),
      worktreePath: entry.path,
      branch: entry.branch || null,
      head: entry.head || null,
      exists: existsSync(entry.path),
    }));

  return { ok: true, repoRoot, worktrees };
}

/**
 * Inspect working-tree and branch diff --stat for one worker worktree or all active worktrees.
 *
 * @param {{ worker?: string, repo?: string, baseRef?: string }} [options]
 */
export function diffWorktree({ worker, repo = process.cwd(), baseRef = 'HEAD' } = {}) {
  const repoRoot = resolveRepoRoot(repo);
  const mainHead = runGit(repoRoot, ['rev-parse', '--verify', baseRef], { allowFail: true }).stdout.trim() || null;

  const targets = worker
    ? [{ worker: assertValidWorkerId(worker), worktreePath: worktreePathFor(repoRoot, worker), branch: branchNameFor(worker) }]
    : listWorktrees({ repo: repoRoot }).worktrees;

  const reports = [];
  for (const item of targets) {
    if (!existsSync(item.worktreePath)) {
      throw swarmError('WORKTREE_NOT_FOUND', `Worktree does not exist for ${item.worker}: ${item.worktreePath}`);
    }
    const statusShort = runGit(item.worktreePath, ['status', '--short']).stdout;
    const workingStat = runGit(item.worktreePath, ['diff', '--stat', 'HEAD']).stdout;
    const branchStat = mainHead
      ? runGit(item.worktreePath, ['diff', '--stat', `${mainHead}..HEAD`], { allowFail: true }).stdout
      : '';
    const untracked = runGit(item.worktreePath, ['ls-files', '--others', '--exclude-standard']).stdout
      .split(/\r?\n/)
      .filter(Boolean);

    const combinedStat = [branchStat, workingStat].filter(Boolean).join('\n').trim();
    reports.push({
      worker: item.worker,
      worktreePath: item.worktreePath,
      branch: item.branch,
      dirty: Boolean(statusShort),
      statusShort,
      untrackedFiles: untracked,
      branchDiffStat: branchStat,
      workingDiffStat: workingStat,
      diffStat: combinedStat,
    });
  }

  return {
    ok: true,
    repoRoot,
    count: reports.length,
    reports,
  };
}

/**
 * Remove a worker worktree and optionally clean up its swarm/<worker> branch.
 *
 * @param {{ worker: string, repo?: string, keepBranch?: boolean }} options
 */
export function removeWorktree({ worker, repo = process.cwd(), keepBranch = false }) {
  const workerId = assertValidWorkerId(worker);
  const repoRoot = resolveRepoRoot(repo);
  const targetPath = worktreePathFor(repoRoot, workerId);
  const branch = branchNameFor(workerId);

  let removedWorktree = false;
  const listed = parsePorcelainWorktrees(runGit(repoRoot, ['worktree', 'list', '--porcelain']).stdout);
  if (listed.some((w) => w.path === resolve(targetPath))) {
    runGit(repoRoot, ['worktree', 'remove', '--force', targetPath]);
    removedWorktree = true;
  } else if (existsSync(targetPath)) {
    rmSync(targetPath, RM_RETRY_OPTS);
    removedWorktree = true;
  }
  runGit(repoRoot, ['worktree', 'prune'], { allowFail: true });

  let deletedBranch = false;
  if (!keepBranch) {
    const hasBranch = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).ok;
    if (hasBranch) {
      const delRes = runGit(repoRoot, ['branch', '-D', branch], { allowFail: true });
      deletedBranch = delRes.ok;
    }
  }

  return {
    ok: true,
    worker: workerId,
    repoRoot,
    worktreePath: targetPath,
    branch,
    removedWorktree,
    deletedBranch,
  };
}
