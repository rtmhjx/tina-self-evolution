#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(DEMO_DIR, '..', '..');

function parseArgs(argv) {
  const opts = {
    cli: process.env.CORTICO_SWARM_CLI_DIR || null,
    wse: process.env.CORTICO_WSE_DIR || null,
    selfEvo: process.env.CORTICO_SELF_EVO_DIR || null,
    outDir: process.env.CORTICO_DEMO_OUT_DIR ? resolve(process.env.CORTICO_DEMO_OUT_DIR) : join(DEMO_DIR, 'demo-output'),
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--cli' && argv[i + 1]) opts.cli = resolve(argv[++i]);
    else if (a === '--wse' && argv[i + 1]) opts.wse = resolve(argv[++i]);
    else if (a === '--self-evo' && argv[i + 1]) opts.selfEvo = resolve(argv[++i]);
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function resolvePackageDir({ explicit, pkgName, markerRel, candidates = [] }) {
  const all = [explicit, ...candidates].filter(Boolean);
  for (const dir of all) {
    if (existsSync(resolve(dir, markerRel))) return resolve(dir);
  }
  try {
    const pkgJson = require.resolve(`${pkgName}/package.json`, { paths: [DEMO_DIR, ROOT_DIR, process.cwd()] });
    const dir = dirname(pkgJson);
    if (existsSync(resolve(dir, markerRel))) return dir;
  } catch {
    // Fallback resolution continues below.
  }
  throw new Error(`Unable to locate ${pkgName} (expected ${markerRel}). Set package directory via CLI flag or env var.`);
}

async function findFreeBasePort() {
  const check = (port) => new Promise((resolvePort) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => resolvePort(false));
    srv.once('listening', () => srv.close(() => resolvePort(true)));
    srv.listen(port, '127.0.0.1');
  });
  for (let i = 0; i < 30; i += 1) {
    const base = 19000 + Math.floor(Math.random() * 20000);
    const checks = await Promise.all([0, 10, 11, 21, 22, 31, 32].map((off) => check(base + off)));
    if (checks.every(Boolean)) return base;
  }
  throw new Error('Could not find free ephemeral port block');
}

async function runNode(scriptPath, args, { cwd = process.cwd(), env = process.env } = {}) {
  const res = await execFileAsync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return res.stdout;
}

function createSampleGitRepo(repoDir) {
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'test'), { recursive: true });

  writeFileSync(
    join(repoDir, 'package.json'),
    `${JSON.stringify({
      name: 'hello-swarm-sample',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test "test/*.test.mjs"' },
    }, null, 2)}\n`,
    'utf8',
  );

  writeFileSync(
    join(repoDir, 'src', 'math.mjs'),
    [
      'export function add(a, b) {',
      '  return a + b;',
      '}',
      '',
      'export function multiply(a, b) {',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoDir, 'src', 'text.mjs'),
    [
      'export function titleCase(value) {',
      '  return String(value).trim();',
      '}',
      '',
      'export function slugify(value) {',
      "  return '';",
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoDir, 'test', 'math.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add, multiply } from '../src/math.mjs';",
      '',
      "test('math operations', () => {",
      '  assert.equal(add(2, 3), 5);',
      '  assert.equal(multiply(6, 7), 42);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoDir, 'test', 'text.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { slugify, titleCase } from '../src/text.mjs';",
      '',
      "test('text operations', () => {",
      "  assert.equal(titleCase(' hello '), 'hello');",
      "  assert.equal(slugify('Swarm Ready 2026!'), 'swarm-ready-2026');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  git(['init']);
  git(['add', '.']);
  git(['-c', 'user.name=swarm', '-c', 'user.email=swarm@localhost', 'commit', '-m', 'initial sample repo']);
}

function writeSyntheticSwarmToolcalls(telemetryDir) {
  mkdirSync(telemetryDir, { recursive: true });
  const baseMs = Date.now() - 120_000;
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  const records = [
    { ts: iso(10), run: 'demo-swarm-run', round: 1, resp: 'r1', role: 'worker-a', tool: 'read_file', args: { path: 'notes.md' }, receipt: 'ok', failed: false },
    { ts: iso(20), run: 'demo-swarm-run', round: 2, resp: 'r2', role: 'worker-a', tool: 'workspace_run', args: { script: 'head -n 20 src/math.mjs' }, receipt: 'RUN exit=0\nexport function add', failed: false },
    { ts: iso(30), run: 'demo-swarm-run', round: 3, resp: 'r3', role: 'worker-a', tool: 'workspace_run', args: { script: 'grep -rn "multiply" src/' }, receipt: 'RUN exit=0\nsrc/math.mjs:5', failed: false },
    { ts: iso(40), run: 'demo-swarm-run', round: 4, resp: 'r4', role: 'worker-a', tool: 'workspace_read', args: { paths: ['src/math.mjs:1-10'] }, receipt: '1:aa|export function add', failed: false },
    { ts: iso(50), run: 'demo-swarm-run', round: 5, resp: 'r5', role: 'worker-a', tool: 'workspace_edit', args: { path: 'src/math.mjs', old: 'return 0;', new: 'return a * b;' }, receipt: 'EDIT src/math.mjs (1 replacement)', failed: false },
    { ts: iso(60), run: 'demo-swarm-run', round: 6, resp: 'r6', role: 'worker-b', tool: 'workspace_edit', args: { path: 'src/text.mjs', old: "return '';", new: 'slugify impl' }, receipt: 'EDIT src/text.mjs (1 replacement)', failed: false },
    { ts: iso(70), run: 'demo-swarm-run', round: 7, resp: 'r7', role: 'worker-b', tool: 'workspace_run', args: { script: 'node --test test/text.test.mjs' }, receipt: 'RUN exit=0\npass 1', failed: false },
  ];

  const usageRows = records.map((r) => ({
    ts: r.ts,
    run: r.run,
    round: r.round,
    model: 'deepseek-flash',
    promptTokens: 32000 + r.round * 800,
  }));

  const toolcallsPath = join(telemetryDir, 'toolcalls.jsonl');
  writeFileSync(toolcallsPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  writeFileSync(join(telemetryDir, 'usage.jsonl'), `${usageRows.map((u) => JSON.stringify(u)).join('\n')}\n`, 'utf8');
  return toolcallsPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node run-demo.mjs [--cli <dir>] [--wse <dir>] [--self-evo <dir>] [--out-dir <dir>] [--json]');
    return;
  }

  const startedAt = Date.now();
  const cliPkgDir = resolvePackageDir({
    explicit: opts.cli,
    pkgName: 'cortico-swarm-cli',
    markerRel: 'bin/cortico-swarm.mjs',
    candidates: [
      resolve(ROOT_DIR, 'packages', 'cortico-swarm-cli'),
    ],
  });
  const wsePkgDir = resolvePackageDir({
    explicit: opts.wse,
    pkgName: 'cortico-world-self-evolution',
    markerRel: 'bin/wse.mjs',
    candidates: [
      resolve(ROOT_DIR, 'packages', 'cortico-world-self-evolution'),
    ],
  });
  const selfEvoPkgDir = resolvePackageDir({
    explicit: opts.selfEvo,
    pkgName: 'cortico-self-evo',
    markerRel: 'bin/self-evo.mjs',
    candidates: [
      resolve(ROOT_DIR, 'packages', 'cortico-self-evo'),
    ],
  });

  const cliBin = join(cliPkgDir, 'bin', 'cortico-swarm.mjs');
  const wseBin = join(wsePkgDir, 'bin', 'wse.mjs');
  const selfEvoBin = join(selfEvoPkgDir, 'bin', 'self-evo.mjs');

  const { workspaceRead } = await import(pathToFileURL(join(wsePkgDir, 'src', 'tools', 'read.mjs')).href);
  const { workspaceEdit } = await import(pathToFileURL(join(wsePkgDir, 'src', 'tools', 'edit.mjs')).href);
  const { isPidAlive } = await import(pathToFileURL(join(cliPkgDir, 'src', 'index.mjs')).href);

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hello-swarm-demo-'));
  const repoDir = join(tmpRoot, 'sample-repo');
  const swarmDir = join(tmpRoot, 'swarm-fleet');
  const wseStateDir = join(tmpRoot, 'wse-state');
  const telemetryDir = join(tmpRoot, 'telemetry');

  mkdirSync(opts.outDir, { recursive: true });
  let trackedPids = [];

  try {
    // 1. Create sample Git repo
    createSampleGitRepo(repoDir);
    const basePort = await findFreeBasePort();

    // 2. Initialize 1 Flagship + 2 Workers
    const initJson = JSON.parse(await runNode(cliBin, [
      'init',
      '--dir', swarmDir,
      '--preset', '1-flagship-2-workers',
      '--base-port', String(basePort),
      '--json',
    ]));
    assert.equal(initJson.totalNodes, 3);

    // 3. Boot offline loopback mock fleet with worktrees
    const upJson = JSON.parse(await runNode(cliBin, [
      'up',
      '--dir', swarmDir,
      '--mode', 'mock',
      '--worktree',
      '--repo', repoDir,
      '--json',
    ]));
    trackedPids = Object.values(upJson.services).map((s) => s.pid);

    // 4. Concurrent "SWARM IT" dispatch to Worker A and Worker B
    const wtA = upJson.worktrees['worker-a'];
    const wtB = upJson.worktrees['worker-b'];
    assert.ok(wtA && wtB, 'worker worktrees must be created');

    const dispAPromise = runNode(cliBin, [
      'dispatch',
      '--dir', swarmDir,
      '--worker', 'worker-a',
      '--task', 'task-math-impl',
      '--goal', 'Implement multiply(a, b) in src/math.mjs and verify math.test.mjs',
      '--worktree',
      '--repo', repoDir,
      '--hold-ms', '300',
      '--wait',
      '--json',
    ]);
    const dispBPromise = runNode(cliBin, [
      'dispatch',
      '--dir', swarmDir,
      '--worker', 'worker-b',
      '--task', 'task-text-impl',
      '--goal', 'Implement slugify(value) in src/text.mjs and verify text.test.mjs',
      '--worktree',
      '--repo', repoDir,
      '--hold-ms', '300',
      '--wait',
      '--json',
    ]);

    // While workers are active, verify flagship stays non-blocking and status --json responds cleanly
    const midStatus = JSON.parse(await runNode(cliBin, ['status', '--dir', swarmDir, '--json']));
    const midFlagship = midStatus.nodes.find((n) => n.id === 'flagship');
    assert.equal(midFlagship.live.nonBlocking, true);
    assert.equal(midFlagship.live.runPhase.state, 'ready');

    // Workers edit their respective isolated worktrees using cortico-world-self-evolution@4.1.0 tools and run tests
    const mathFileInA = join(wtA, 'src', 'math.mjs');
    const textFileInB = join(wtB, 'src', 'text.mjs');
    const originalMathContent = readFileSync(mathFileInA, 'utf8');

    const [editAReceipt, editBReceipt] = await Promise.all([
      (async () => {
        await workspaceRead({ path: 'src/math.mjs' }, { rootDir: wtA, stateDir: wseStateDir });
        return workspaceEdit(
          {
            path: 'src/math.mjs',
            oldString: '  return 0;',
            newString: '  return a * b;',
          },
          { rootDir: wtA, stateDir: wseStateDir },
        );
      })(),
      (async () => {
        await workspaceRead({ path: 'src/text.mjs' }, { rootDir: wtB, stateDir: wseStateDir });
        return workspaceEdit(
          {
            path: 'src/text.mjs',
            oldString: "  return '';",
            newString: "  return String(value).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');",
          },
          { rootDir: wtB, stateDir: wseStateDir },
        );
      })(),
    ]);

    assert.match(editAReceipt, /preimage: id=/);
    assert.match(editBReceipt, /preimage: id=/);

    const [testAOut, testBOut, dispARaw, dispBRaw] = await Promise.all([
      execFileAsync(process.execPath, ['--test', 'test/math.test.mjs'], { cwd: wtA, encoding: 'utf8', windowsHide: true }),
      execFileAsync(process.execPath, ['--test', 'test/text.test.mjs'], { cwd: wtB, encoding: 'utf8', windowsHide: true }),
      dispAPromise,
      dispBPromise,
    ]);
    const dispA = JSON.parse(dispARaw);
    const dispB = JSON.parse(dispBRaw);
    assert.equal(dispA.completion.status, 'done');
    assert.equal(dispB.completion.status, 'done');

    // Verify worktree diff --stat across both parallel workers
    const wtDiff = JSON.parse(await runNode(cliBin, ['worktree', 'diff', '--repo', repoDir, '--json']));
    assert.equal(wtDiff.count, 2);

    // 5. Verify wse changed / diff / undo atomic rollback on worker-a's file
    const wseChangedOut = await runNode(wseBin, ['--state-dir', wseStateDir, 'changed']);
    assert.match(wseChangedOut, /math\.mjs/);
    assert.match(wseChangedOut, /text\.mjs/);

    const wseDiffOut = await runNode(wseBin, ['--state-dir', wseStateDir, 'diff', mathFileInA]);
    assert.match(wseDiffOut, /\+  return a \* b;/);

    const wseUndoOut = await runNode(wseBin, ['--state-dir', wseStateDir, 'undo', mathFileInA]);
    assert.match(wseUndoOut, /Restored/);
    assert.equal(readFileSync(mathFileInA, 'utf8'), originalMathContent, 'wse undo must atomically restore original content');

    // 6. Generate privacy-redacted self-evo audit report
    const toolcallsPath = writeSyntheticSwarmToolcalls(telemetryDir);
    const auditReportPath = join(opts.outDir, 'swarm-audit-report.md');
    const auditJson = JSON.parse(await runNode(selfEvoBin, [
      'audit',
      '--input', toolcallsPath,
      '--out', auditReportPath,
      '--json',
    ]));
    assert.equal(auditJson.privacy.redacted, true);
    assert.equal(existsSync(auditReportPath), true);

    // 7. Stop all swarm process trees cleanly
    const downJson = JSON.parse(await runNode(cliBin, ['down', '--dir', swarmDir, '--json']));
    assert.equal(downJson.ok, true);
    const aliveAfterDown = trackedPids.filter((pid) => isPidAlive(pid));
    assert.equal(aliveAfterDown.length, 0, 'All child PIDs must exit after down');

    const summary = {
      ok: true,
      durationMs: Date.now() - startedAt,
      fleet: {
        preset: initJson.presetId,
        totalNodes: initJson.totalNodes,
        bindHost: initJson.bindHost,
        flagshipNonBlocking: true,
      },
      dispatches: [
        { worker: 'worker-a', taskId: dispA.fence.taskId, status: dispA.completion.status, testPassed: /pass 1/i.test(testAOut.stdout) },
        { worker: 'worker-b', taskId: dispB.fence.taskId, status: dispB.completion.status, testPassed: /pass 1/i.test(testBOut.stdout) },
      ],
      worktreeDiffs: wtDiff.reports.map((r) => ({
        worker: r.worker,
        branch: r.branch,
        diffStat: r.diffStat,
      })),
      wseRollback: {
        changedRecorded: true,
        undoRestoredExactOriginal: true,
      },
      selfEvoAudit: {
        reportFile: 'swarm-audit-report.md',
        redacted: auditJson.privacy.redacted,
        shellGravityCalls: auditJson.shellGravity.calls,
        swapSurvivalPass: auditJson.matrix.swapSurvivalPass,
      },
      processCleanup: {
        stoppedCount: downJson.stopped.length,
        orphanPidsRemaining: aliveAfterDown.length,
      },
    };

    writeFileSync(join(opts.outDir, 'demo-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('=== Hello Swarm 5-Minute Demo (Offline Mock + Worktree + WSE Undo + Self-Evo Audit) ===');
      console.log(`Fleet       : 1 Flagship (non-blocking) + 2 Workers on ${initJson.bindHost}`);
      console.log(`Worker A    : ${dispA.fence.taskId} -> ${dispA.completion.status} (math.test.mjs PASS)`);
      console.log(`Worker B    : ${dispB.fence.taskId} -> ${dispB.completion.status} (text.test.mjs PASS)`);
      console.log('WSE Undo    : preimage recorded & atomically restored via wse undo');
      console.log(`Audit Report: ${auditReportPath}`);
      console.log(`Cleanup     : stopped ${downJson.stopped.length} process(es), orphans=${aliveAfterDown.length}`);
      console.log(`Duration    : ${summary.durationMs}ms`);
    }
  } finally {
    if (existsSync(join(swarmDir, '.runtime', 'state.json'))) {
      await runNode(cliBin, ['down', '--dir', swarmDir, '--json']).catch(() => {});
    }
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(`Demo failed: ${err?.message || err}`);
  process.exit(1);
});
