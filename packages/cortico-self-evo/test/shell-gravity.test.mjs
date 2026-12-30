import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReflexRouter,
  ReflexStore,
  createSelfEvoHook,
  detectShellGravity,
  detectToolSurfaceOverlap,
  extractBadSmells,
  extractPreFlightSignals,
  lintCatalogFile,
  loadCatalogFile,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');

test('detectShellGravity classifies Linux/POSIX and Windows PowerShell pure read/search calls while rejecting writes/execs', () => {
  // POSIX pure read/search commands
  for (const script of [
    'head -n 40 src/app.mjs',
    "cd repo && sed -n '10,60p' src/router.mjs",
    'grep -rn "computeBrainFog" src/',
    'rg --line-number "ReflexStore" src/',
    'cat package.json | head -n 20',
    "awk '{print $1}' logs/metrics.txt",
    'find src -name "*.mjs" 2>/dev/null',
    'ls -la src/',
    'grep -rn "x > y" src/',
  ]) {
    const res = detectShellGravity('workspace_run', { script });
    assert.equal(res.isShellGravity, true, `expected Shell Gravity for POSIX: ${script}`);
    assert.equal(res.platform, 'posix');
    assert.ok(res.commands.length >= 1);
  }

  // Windows PowerShell pure read/search commands
  for (const script of [
    'Get-Content C:\\project\\src\\app.mjs -TotalCount 40',
    'Set-Location C:\\project; Select-String -Path src\\*.mjs -Pattern "route"',
    'Get-ChildItem -Path C:\\project\\src -Recurse -Filter *.mjs',
  ]) {
    const res = detectShellGravity('workspace_run', { script });
    assert.equal(res.isShellGravity, true, `expected Shell Gravity for PowerShell: ${script}`);
    assert.equal(res.platform, 'powershell');
    assert.ok(res.commands.length >= 1);
  }

  // Non-gravity write / mutation / test execution commands
  for (const script of [
    "cat <<'EOF' > out.txt\nhello\nEOF",
    "sed -i 's/foo/bar/g' src/app.mjs",
    'find . -name "*.tmp" -delete',
    'node --test test/app.test.mjs',
    'npm run build',
    'Get-Content a.txt | Set-Content b.txt',
    'git status',
  ]) {
    const res = detectShellGravity('workspace_run', { script });
    assert.equal(res.isShellGravity, false, `did not expect Shell Gravity for mutation/exec: ${script}`);
  }

  // PowerShell concatenation & escaped percent pre-flight signals
  const psSignals = extractPreFlightSignals('workspace_run', { script: 'Write-Output$msg' });
  assert.ok(psSignals.includes('wire_ps_concat'));
  assert.ok(extractBadSmells('workspace_run', { script: 'Get-Content$path' }).includes('ps_concat_smell'));
});

test('detectToolSurfaceOverlap identifies overlapping Cortico built-in and workspace tool surfaces', () => {
  const mixed = detectToolSurfaceOverlap(['read_file', 'grep_files', 'workspace_read', 'workspace_search', 'workspace_run']);
  assert.equal(mixed.overlap, true);
  assert.equal(mixed.hasWorkspaceReadOrSearch, true);
  assert.deepEqual(mixed.builtinFileTools.sort(), ['grep_files', 'read_file']);

  const workspaceOnly = detectToolSurfaceOverlap(['workspace_read', 'workspace_edit', 'workspace_run']);
  assert.equal(workspaceOnly.overlap, false);
  assert.equal(workspaceOnly.hasWorkspaceReadOrSearch, true);

  const builtinOnly = detectToolSurfaceOverlap(['read_file', 'grep_files']);
  assert.equal(builtinOnly.overlap, false);
  assert.equal(builtinOnly.hasWorkspaceReadOrSearch, false);
});

test('custom read hint fires only when workspace_read/search is allowed and streak >= 2, adapting text on tool-surface overlap', async () => {
  const lint = await lintCatalogFile(CATALOG_PATH);
  assert.equal(lint.ok, true);
  assert.equal(lint.errorCount, 0);
  assert.equal(lint.warningCount, 0);

  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'shell-gravity-test'));
  assert.equal(store.getReflex('workspace-shell-gravity-nudge'), null);
  store.upsertReflex({
    id: 'custom-read-note', L2: 'Read detected.', L3: 'Read detected.', overlapNote: '宿主机真实文件/代码仓',
    triggers: { tools: ['workspace_run'], signalGate: { anyOfSignals: ['shell_gravity_streak'],
      requireAllowedToolsAny: ['workspace_read', 'workspace_search'] } },
  });
  const router = new ReflexRouter(store);

  // Streak = 1 -> does NOT fire
  const streak1 = router.route({
    sessionId: 'sg-1',
    round: 1,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    lastTool: 'workspace_run',
    allowedTools: ['workspace_run', 'workspace_read', 'workspace_search'],
    shellGravityStreak: 1,
    includeGauge: false,
  });
  assert.equal(streak1.selected.some((s) => s.reflex.id === 'custom-read-note'), false);

  // Streak >= 2, but workspace_read/workspace_search NOT in allowedTools -> suppressed
  const noReadAllowed = router.route({
    sessionId: 'sg-no-read',
    round: 2,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    lastTool: 'workspace_run',
    allowedTools: ['workspace_run'],
    shellGravityStreak: 2,
    includeGauge: false,
  });
  assert.equal(noReadAllowed.selected.some((s) => s.reflex.id === 'custom-read-note'), false);
  assert.ok(noReadAllowed.suppressed.some((s) => s.id === 'custom-read-note' && s.reason === 'required-tool-unavailable'));

  // Streak >= 2 with workspace_read available, NO overlap -> fires without overlap note
  const noOverlap = router.route({
    sessionId: 'sg-clean',
    round: 2,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    lastTool: 'workspace_run',
    allowedTools: ['workspace_run', 'workspace_read', 'workspace_search'],
    shellGravityStreak: 2,
    includeGauge: false,
  });
  const cardClean = noOverlap.selected.find((s) => s.reflex.id === 'custom-read-note');
  assert.ok(cardClean);
  assert.equal(noOverlap.toolSurfaceOverlap, false);
  assert.equal(cardClean.projected.text.includes('宿主机真实文件'), false);

  // Streak >= 2 WITH built-in read_file overlap -> fires and includes host-workspace disambiguation note
  const withOverlap = router.route({
    sessionId: 'sg-overlap',
    round: 2,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    lastTool: 'workspace_run',
    allowedTools: ['read_file', 'grep_files', 'workspace_run', 'workspace_read', 'workspace_search'],
    shellGravityStreak: 3,
    includeGauge: false,
  });
  const cardOverlap = withOverlap.selected.find((s) => s.reflex.id === 'custom-read-note');
  assert.ok(cardOverlap);
  assert.equal(withOverlap.toolSurfaceOverlap, true);
  assert.ok(cardOverlap.projected.text.includes('宿主机真实文件/代码仓'));

  // Hook tracks streak across consecutive PowerShell read calls and resets on workspace_read
  const hook = createSelfEvoHook({ mode: 'shadow', store });
  hook.afterTool({ sessionId: 'sg-hook', tool: 'workspace_run', args: { script: 'Get-Content src\\a.mjs' }, receipt: 'RUN exit=0' });
  const a2 = hook.afterTool({ sessionId: 'sg-hook', tool: 'workspace_run', args: { script: 'Select-String -Path src\\*.mjs -Pattern "fn"' }, receipt: 'RUN exit=0' });
  assert.equal(a2.shellGravityStreak, 2);

  const pre3 = hook.beforeRequest({
    sessionId: 'sg-hook',
    outbound: [{ role: 'user', content: 'inspect next file' }],
    spec: { model: 'deepseek-flash', contextWindow: 128_000 },
    activeTools: ['workspace_run', 'workspace_read', 'read_file'],
  });
  assert.ok(pre3.route.selected.some((s) => s.reflex.id === 'custom-read-note'));

  const a3 = hook.afterTool({ sessionId: 'sg-hook', tool: 'workspace_read', args: { paths: ['src/a.mjs:1-40'] }, receipt: '1:aa|const x = 1;' });
  assert.equal(a3.shellGravityStreak, 0);
  hook.close();

  store.close();
});
