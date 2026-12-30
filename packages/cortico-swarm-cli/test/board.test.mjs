import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import {
  BOARD_CSP_HEADER,
  collectBoardSnapshot,
  dispatchTask,
  downSwarm,
  initSwarm,
  isPidAlive,
  isPortAvailable,
  startBoardServer,
  upSwarm,
} from '../src/index.mjs';
import { createCleanup, findFreeBasePort, initTempGitRepo } from './_helpers.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(fileURLToPath(import.meta.url), '../../bin/cortico-swarm.mjs');

async function runCliJson(args) {
  const res = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return JSON.parse(res.stdout);
}

test('board rejects non-loopback hosts such as 0.0.0.0 and external IPs', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-board-host-');
  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });

  for (const badHost of ['0.0.0.0', '203.0.113.10', '::', 'example.com']) {
    await assert.rejects(
      () => startBoardServer({ swarmDir, host: badHost, port: 0 }),
      { code: 'NON_LOOPBACK_HOST_FORBIDDEN' },
    );
  }
});

test('board aggregates mock fleet, 4-tuple fences, episodes, self-mem, worktrees, XSS-safe HTML, CSP, 405, and immediate port release', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-board-e2e-');
  const swarmDir = join(root, 'fleet');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  initTempGitRepo(repoDir);

  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });

  cleanup.defer(async () => {
    await downSwarm({ dir: swarmDir }).catch(() => {});
  });

  const upRes = await upSwarm({ dir: swarmDir, mode: 'mock', worktree: true, repo: repoDir });
  for (const svc of Object.values(upRes.services)) {
    cleanup.trackPid(svc.pid);
  }

  // Write an optional redacted self-evo audit JSON to verify honest telemetry attachment
  const auditPath = join(root, 'self-evo-audit.json');
  writeFileSync(
    auditPath,
    JSON.stringify({
      packageVersion: '0.3.1',
      generatedAt: '2026-12-18T00:00:00.000Z',
      privacy: { redacted: true },
      overview: {
        totalCallsScanned: 7,
        totalRoundsSimulated: 7,
        failedCallsObserved: 0,
        shadowTriggeredRounds: 3,
        shadowTriggerRatePct: 42.9,
        strongClearGatedRounds: 2,
        swapSurvivalPass: true,
        latencySlaPass: true,
      },
      shellGravity: {
        calls: 2,
        gravityShareOfRunsPct: 66.7,
        maxStreak: 2,
        nudgeTriggersObserved: 1,
      },
      tokenOverhead: {
        baselineEstTokens: 480,
        thinnedEstTokens: 320,
        netTokensSaved: 160,
        netTokenReductionPct: 33.3,
        latencyMs: { p50Ms: 0.4, p95Ms: 0.8 },
      },
      toolSurfaceOverlap: {
        detected: false,
        builtinFileToolsCount: 1,
        workspaceToolsCount: 3,
      },
    }),
    'utf8',
  );

  // Dispatch one completed task with an XSS-attempt goal and one in-flight task
  const xssGoal = 'Check XSS <script>alert(1)</script> & <img src=x onerror=alert(2)>';
  const doneDispatch = await dispatchTask({
    dir: swarmDir,
    worker: 'worker-a',
    task: 'task-xss-01',
    goal: xssGoal,
    worktree: true,
    repo: repoDir,
    holdMs: 30,
    wait: true,
  });
  assert.equal(doneDispatch.completion.status, 'done');

  const liveDispatch = await dispatchTask({
    dir: swarmDir,
    worker: 'worker-b',
    task: 'task-inflight-02',
    goal: 'Active task running on worker-b',
    worktree: true,
    repo: repoDir,
    holdMs: 4000,
    wait: false,
  });
  assert.equal(liveDispatch.fence.taskId, 'task-inflight-02');

  const board = await startBoardServer({
    swarmDir,
    host: '127.0.0.1',
    port: 0,
    pollMs: 1500,
    repoDir,
    selfEvoAuditPath: auditPath,
  });
  cleanup.defer(async () => {
    await board.close();
  });

  // 1. /healthz
  const healthRes = await fetch(`${board.url}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    mode: 'read-only-board',
    host: '127.0.0.1',
    port: board.port,
  });

  // 2. /api/snapshot
  const snapRes = await fetch(`${board.url}/api/snapshot`);
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.headers.get('cache-control'), 'no-store');
  assert.equal(snapRes.headers.get('x-content-type-options'), 'nosniff');
  const snap = await snapRes.json();

  assert.equal(snap.ok, true);
  assert.equal(snap.readOnly, true);
  assert.equal(snap.swarm.mode, 'mock');
  assert.equal(snap.swarm.runningCount, 4);
  assert.equal(snap.fleet.length, 3); // flagship + worker-a + worker-b

  const flagship = snap.fleet.find((n) => n.id === 'flagship');
  assert.equal(flagship.online, true);
  assert.equal(flagship.role, 'flagship');
  assert.equal(flagship.nonBlocking, true);
  assert.equal(flagship.allowSelfPatch, true);

  const workerA = snap.fleet.find((n) => n.id === 'worker-a');
  assert.equal(workerA.online, true);
  assert.equal(workerA.role, 'worker');
  assert.equal(workerA.allowSelfPatch, false);
  assert.deepEqual(workerA.rounds, { soft: 0, hard: 0 });
  assert.deepEqual(flagship.rounds, workerA.rounds);
  assert.equal(workerA.roundsSource, 'live');
  assert.equal(snap.swarm.workerRoundsMixed, false);
  assert.deepEqual(snap.swarm.workerRounds, workerA.rounds);
  assert.equal(workerA.assignmentRev, 1);
  assert.equal(workerA.epoch, 1);
  assert.equal(workerA.hop, 1);
  assert.equal(workerA.reportSeq, 1);
  assert.equal(workerA.idleWhileRunningMs, 0);
  assert.ok(workerA.worktreePath?.includes('worker-a'));

  const workerB = snap.fleet.find((n) => n.id === 'worker-b');
  assert.equal(workerB.online, true);
  assert.equal(workerB.activeTaskId, 'task-inflight-02');
  assert.equal(workerB.runPhase.state, 'running');
  assert.equal(workerB.assignmentRev, 1);
  assert.equal(workerB.epoch, 1);
  assert.equal(workerB.hop, 1);
  assert.equal(workerB.reportSeq, 0);

  // Episodes & counts
  assert.equal(snap.episodes.count, 3); // task-xss-01 dispatch + complete, task-inflight-02 dispatch
  assert.equal(snap.episodes.taskCount, 2);
  assert.equal(snap.episodes.latestTaskStatusCounts.done, 1);
  assert.equal(snap.episodes.latestTaskStatusCounts.running, 1);
  assert.ok(snap.episodes.recent.some((e) => e.taskId === 'task-xss-01' && e.goal === xssGoal));

  // Self-Mem & Worktrees & Self-Evo & Rollback hint
  assert.equal(snap.selfMem.reachable, true);
  assert.equal(snap.selfMem.status, 'online');
  assert.equal(snap.selfMem.stats.ledgerMode, 'wal');
  assert.equal(snap.selfMem.stats.canvas, 'SELF.md');

  assert.equal(snap.worktrees.available, true);
  assert.equal(snap.worktrees.count, 2);
  assert.equal(snap.selfEvo.available, true);
  assert.equal(snap.selfEvo.audit.redacted, true);
  assert.equal(snap.selfEvo.audit.tokenOverhead.netTokensSaved, 160);
  assert.match(snap.rollbackHint.commands.changed, /wse changed/);
  assert.match(snap.rollbackHint.commands.undo, /wse undo/);

  // 3. cortico-swarm board --once --json CLI parity
  const onceJson = await runCliJson([
    'board',
    '--dir', swarmDir,
    '--repo', repoDir,
    '--self-evo-audit', auditPath,
    '--once',
    '--json',
  ]);
  assert.equal(onceJson.ok, true);
  assert.equal(onceJson.swarm.runningCount, 4);
  assert.equal(onceJson.episodes.count, 3);
  assert.equal(onceJson.selfMem.reachable, true);

  // 4. GET / security headers, zero external URLs, and XSS escaping
  const htmlRes = await fetch(`${board.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('content-security-policy'), BOARD_CSP_HEADER);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const html = await htmlRes.text();
  assert.equal(/https?:\/\//i.test(html), false, 'Board HTML must not reference any http(s):// external URLs');
  assert.equal(html.includes('<script>alert(1)</script>'), false, 'Raw <script> XSS payload must never appear in HTML');
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true, 'Escaped XSS payload must be present');
  assert.equal(html.includes('<img src=x onerror=alert(2)>'), false, 'Raw <img> XSS payload must never appear in HTML');
  assert.match(html, /wse undo/);
  assert.match(html, /worker rounds soft unset \/ hard unset/);
  assert.match(html, /soft unset \/ hard unset \(live\)/);
  assert.match(html, /id="btn-toggle-poll"/);
  assert.match(html, /id="btn-refresh"/);
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'Expected exactly one inline polling script');
  new vm.Script(scriptMatches[0][1]);

  // 5. Strict read-only: POST / PUT / DELETE / PATCH return 405 Method Not Allowed
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const mutRes = await fetch(`${board.url}/api/snapshot`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mutate: true }),
    });
    assert.equal(mutRes.status, 405, `${method} must return 405`);
    assert.equal(mutRes.headers.get('allow'), 'GET, HEAD');
    const mutBody = await mutRes.json();
    assert.equal(mutBody.error, 'METHOD_NOT_ALLOWED');
  }

  // 6. Close server via server.close() and confirm immediate port release
  const boundPort = board.port;
  await new Promise((resolveClose) => board.server.close(resolveClose));
  const freeAfterClose = await isPortAvailable(boundPort, '127.0.0.1');
  assert.equal(freeAfterClose.available, true, 'Port must be immediately free after server.close()');

  const downRes = await downSwarm({ dir: swarmDir });
  assert.equal(downRes.ok, true);
  for (const s of downRes.stopped) {
    assert.equal(isPidAlive(s.pid), false);
  }
});

test('board reports unavailable subsystems honestly when stopped and handles CLI daemon SIGTERM cleanly', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-board-offline-');
  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });

  const snap = await collectBoardSnapshot({ swarmDir });
  assert.equal(snap.ok, true);
  assert.equal(snap.swarm.mode, 'stopped');
  assert.equal(snap.swarm.runningCount, 0);
  assert.equal(snap.selfMem.status, 'unavailable');
  assert.equal(snap.selfMem.stats, null);
  assert.equal(snap.worktrees.status, 'unavailable');
  assert.equal(snap.selfEvo.status, 'unavailable');
  assert.equal(snap.selfEvo.audit, null);
  for (const node of snap.fleet) {
    assert.equal(node.online, false);
    assert.equal(node.assignmentRev, null);
    assert.equal(node.epoch, null);
    assert.equal(node.hop, null);
    assert.equal(node.reportSeq, null);
    assert.equal(node.idleWhileRunningMs, null);
  }

  // Spawn `cortico-swarm board` in daemon mode and verify graceful SIGTERM shutdown
  const boardPort = basePort + 40;
  const child = spawn(
    process.execPath,
    [CLI_PATH, 'board', '--dir', swarmDir, '--host', '127.0.0.1', '--port', String(boardPort), '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  cleanup.trackPid(child.pid);

  let stdoutBuf = '';
  const startedInfo = await new Promise((resolveStart, rejectStart) => {
    const timer = setTimeout(() => rejectStart(new Error(`Timed out waiting for board CLI startup: ${stdoutBuf}`)), 8000);
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolveStart(JSON.parse(stdoutBuf.slice(0, nl)));
        } catch (err) {
          rejectStart(err);
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectStart(new Error(`Board CLI exited early with code ${code}: ${stdoutBuf}`));
    });
  });

  assert.equal(startedInfo.ok, true);
  assert.equal(startedInfo.port, boardPort);

  const healthRes = await fetch(`${startedInfo.url}/healthz`);
  assert.equal(healthRes.status, 200);

  const exitPromise = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  child.kill('SIGTERM');
  const exitRes = await exitPromise;
  if (process.platform === 'win32') {
    assert.ok(
      exitRes.code === 0 || exitRes.signal === 'SIGTERM',
      `expected clean exit or SIGTERM termination on Windows, got code=${exitRes.code} signal=${exitRes.signal}`,
    );
  } else {
    assert.equal(exitRes.code, 0);
  }

  const freeAfterSignal = await isPortAvailable(boardPort, '127.0.0.1');
  assert.equal(freeAfterSignal.available, true);
});

test('board renders read-only Device Safety view cleanly across unconfigured, configured (tiers/dryRun/leases/estop), XSS payloads, and 405 gate', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-board-device-safety-');
  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });

  // 1. Missing devices.json -> graceful "none configured" fallback in snapshot and HTML
  const unconfSnap = await collectBoardSnapshot({ swarmDir });
  assert.equal(unconfSnap.deviceSafety.configured, false);
  assert.equal(unconfSnap.deviceSafety.status, 'none configured');
  assert.equal(unconfSnap.deviceSafety.deviceCount, 0);

  const unconfBoard = await startBoardServer({ swarmDir, host: '127.0.0.1', port: 0 });
  cleanup.defer(() => unconfBoard.close());
  const unconfHtmlRes = await fetch(`${unconfBoard.url}/`);
  assert.equal(unconfHtmlRes.status, 200);
  assert.equal(unconfHtmlRes.headers.get('content-security-policy'), BOARD_CSP_HEADER);
  const unconfHtml = await unconfHtmlRes.text();
  assert.match(unconfHtml, /Device Safety/);
  assert.match(unconfHtml, /none configured/);
  assert.equal(/<form\b/i.test(unconfHtml), false, 'Board HTML must not contain mutating forms');
  await unconfBoard.close();

  // 2. Write .cortico-swarm/devices.json with mixed tiers, active & expired TTL leases, E-stop, and XSS payloads
  const fixedNow = Date.parse('2026-12-18T12:00:00.000Z');
  const xssDeviceId = '<script>alert("xss-device")</script>';
  const xssPlatform = '<img src=x onerror=alert("xss-plat")>';
  writeFileSync(
    join(swarmDir, 'devices.json'),
    JSON.stringify({
      dryRun: true,
      globalEstop: false,
      devices: [
        {
          deviceId: 'dev-win-01',
          platform: 'windows',
          perceptionTier: 'L2',
          actuationTier: 'A2',
          dryRun: true,
          elevationExpiresAt: '2026-12-18T12:05:00.000Z',
        },
        {
          deviceId: 'dev-expired-02',
          platform: 'linux',
          perceptionTier: 'L3',
          actuationTier: 'A3',
          dryRun: false,
          elevationExpiresAt: '2026-12-18T11:55:00.000Z',
        },
        {
          deviceId: xssDeviceId,
          platform: xssPlatform,
          perceptionTier: 'L1',
          actuationTier: 'A0',
          dryRun: true,
          estop: true,
        },
      ],
    }, null, 2),
    'utf8',
  );

  const confBoard = await startBoardServer({
    swarmDir,
    host: '127.0.0.1',
    port: 0,
    now: () => fixedNow,
  });
  cleanup.defer(() => confBoard.close());

  const snapRes = await fetch(`${confBoard.url}/api/snapshot`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.equal(snap.deviceSafety.configured, true);
  assert.equal(snap.deviceSafety.status, 'estop');
  assert.equal(snap.deviceSafety.source, 'devices.json');
  assert.equal(snap.deviceSafety.deviceCount, 3);
  assert.equal(snap.deviceSafety.highestPerceptionTier, 'L3');
  assert.equal(snap.deviceSafety.highestActuationTier, 'A2'); // dev-expired-02 fell back to A0!
  assert.equal(snap.deviceSafety.dryRun, false);
  assert.equal(snap.deviceSafety.dryRunStatus, 'mixed (2/3 dryRun)');
  assert.equal(snap.deviceSafety.hasActiveElevationLease, true);
  assert.equal(snap.deviceSafety.activeElevationCount, 1);
  assert.equal(snap.deviceSafety.nextElevationExpiresAt, '2026-12-18T12:05:00.000Z');
  assert.equal(snap.deviceSafety.estopActive, true);
  assert.equal(snap.deviceSafety.deviceEstopCount, 1);
  assert.equal(snap.deviceSafety.estopStatus, 'ENGAGED (1 device)');

  const htmlRes = await fetch(`${confBoard.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('content-security-policy'), BOARD_CSP_HEADER);
  const html = await htmlRes.text();
  assert.equal(html.includes(xssDeviceId), false, 'Raw deviceId XSS script tag must not appear in HTML');
  assert.equal(html.includes(xssPlatform), false, 'Raw platform XSS img tag must not appear in HTML');
  assert.equal(html.includes('&lt;script&gt;alert(&quot;xss-device&quot;)&lt;/script&gt;'), true);
  assert.equal(html.includes('&lt;img src=x onerror=alert(&quot;xss-plat&quot;)&gt;'), true);
  assert.match(html, /L3 \/ A2/);
  assert.match(html, /mixed \(2\/3 dryRun\)/);
  assert.match(html, /ENGAGED \(1 device\)/);
  assert.equal(/<form\b/i.test(html), false, 'Board HTML must remain strictly read-only without forms');
  assert.equal([...html.matchAll(/<button\b/gi)].length, 2, 'Only read-only poll/refresh buttons are allowed');
  assert.equal(/https?:\/\//i.test(html), false, 'Board HTML must not reference external URLs');
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1);
  new vm.Script(scriptMatches[0][1]);

  // Verify HEAD and 405 Method Not Allowed on mutating methods
  const headRes = await fetch(`${confBoard.url}/`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const mutRes = await fetch(`${confBoard.url}/api/snapshot`, { method });
    assert.equal(mutRes.status, 405);
    assert.equal(mutRes.headers.get('allow'), 'GET, HEAD');
  }

  // 3. Invalid JSON in devices.json degrades gracefully without breaking board HTML/snapshot
  writeFileSync(join(swarmDir, 'devices.json'), '{bad-json:<script>alert(1)</script>', 'utf8');
  const invalidSnap = await collectBoardSnapshot({ swarmDir });
  assert.equal(invalidSnap.deviceSafety.configured, true);
  assert.equal(invalidSnap.deviceSafety.status, 'invalid');
  assert.ok(invalidSnap.deviceSafety.error);

  // 4. Explicit swarm.json deviceHands.registryPath configuration is respected via CLI --once --json
  const customRegPath = join(swarmDir, 'custom-devices.json');
  writeFileSync(
    customRegPath,
    JSON.stringify({
      dryRun: true,
      devices: [
        { deviceId: 'dev-custom-01', platform: 'android', perceptionTier: 'L2', actuationTier: 'A0', dryRun: true },
      ],
    }),
    'utf8',
  );
  const swarmJsonPath = join(swarmDir, 'swarm.json');
  const swarmCfg = JSON.parse(readFileSync(swarmJsonPath, 'utf8'));
  swarmCfg.deviceHands = { registryPath: 'custom-devices.json' };
  writeFileSync(swarmJsonPath, JSON.stringify(swarmCfg, null, 2), 'utf8');

  const cliSnap = await runCliJson(['board', '--dir', swarmDir, '--once', '--json']);
  assert.equal(cliSnap.deviceSafety.configured, true);
  assert.equal(cliSnap.deviceSafety.source, 'custom-devices.json');
  assert.equal(cliSnap.deviceSafety.deviceCount, 1);
  assert.equal(cliSnap.deviceSafety.highestPerceptionTier, 'L2');
  assert.equal(cliSnap.deviceSafety.highestActuationTier, 'A0');
  assert.equal(cliSnap.deviceSafety.dryRun, true);
  assert.equal(cliSnap.deviceSafety.hasActiveElevationLease, false);
  assert.equal(cliSnap.deviceSafety.estopActive, false);

  // 5. Explicit --devices CLI flag overrides swarm.json/default path
  const overridePath = join(root, 'override-devices.json');
  writeFileSync(
    overridePath,
    JSON.stringify({
      globalEstop: true,
      devices: [
        { deviceId: 'dev-ovr-01', platform: 'windows', perceptionTier: 'L3', actuationTier: 'A0', dryRun: true },
      ],
    }),
    'utf8',
  );
  const overrideSnap = await runCliJson(['board', '--dir', swarmDir, '--devices', overridePath, '--once', '--json']);
  assert.equal(overrideSnap.deviceSafety.configured, true);
  assert.equal(overrideSnap.deviceSafety.globalEstop, true);
  assert.equal(overrideSnap.deviceSafety.estopActive, true);
  assert.equal(overrideSnap.deviceSafety.estopStatus, 'ENGAGED (global)');
  assert.equal(overrideSnap.deviceSafety.highestPerceptionTier, 'L3');
});
