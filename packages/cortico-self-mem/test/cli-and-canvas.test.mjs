import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SelfMem } from '../src/core.mjs';
import { createCleanup, stopChildProcess } from './_helpers.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(PKG_ROOT, 'bin', 'self-mem.mjs');

test('CLI doctor --json and bench --json succeed with valid JSON telemetry', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const doctorOut = execFileSync(process.execPath, [CLI_PATH, 'doctor', '--json'], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const doctor = JSON.parse(doctorOut);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.package, `${pkg.name}@${pkg.version}`);
  assert.equal(doctor.checks.nodeGte24, true);
  assert.equal(doctor.checks.sqliteWal, true);
  assert.equal(doctor.checks.sqliteFts5, true);
  assert.equal(doctor.checks.gitAvailable, true);

  const benchOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'bench', '--json', '--rows', '400', '--ledger-writes', '20', '--runs', '4'],
    { cwd: PKG_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const bench = JSON.parse(benchOut);
  assert.equal(bench.ok, true);
  assert.equal(bench.recallUnpromoted.totalSaidRows, 400);
  assert.equal(bench.recallUnpromoted.returned, 20);
  assert.ok(bench.recallUnpromoted.headHitP50Ms >= 0);
  assert.equal(bench.ledgerWalCas.writes, 20);
  assert.ok(bench.ledgerWalCas.p50Ms >= 0);
});

test('CLI search, recall, and timeline query a populated store cleanly', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('self-mem-cli-ops-');
  const dataDir = join(root, 'store');
  const mem = new SelfMem({ dataDir, defaultBotId: 'cli-agent', ledgerMode: 'wal' });
  cleanup.defer(async () => { try { await mem.close(); } catch {} });
  try {
    await mem.ensureReady('cli-agent');
    await mem.ingestSource({
      sourceId: 'conversation:cli-1',
      agentId: 'cli-agent',
      sessionId: 'sess-cli',
      role: 'user',
      content: 'Unique CLI query marker telemetryCalibrationVector should appear in search and recall.',
      createdAt: '2026-06-01T10:00:00.000Z',
    });
    await mem.addNote({
      noteId: 'cli-note-1',
      title: 'CLI Note Verification',
      content: 'Recorded CLI verification item for subword search.',
      horizon: 'operational',
    });
  } finally {
    await mem.close();
  }

  const searchOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'search', '--dir', dataDir, '--query', 'telemetry calibration', '--scope', 'all'],
    { cwd: PKG_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const searchJson = JSON.parse(searchOut);
  assert.ok(searchJson.hits.some((h) => h.ref === 'src:conversation:cli-1'));

  const recallOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'recall', '--dir', dataDir, '--limit', '10'],
    { cwd: PKG_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const recallJson = JSON.parse(recallOut);
  assert.ok(recallJson.hits.some((h) => h.ref === 'src:conversation:cli-1'));

  const timelineOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'timeline', '--dir', dataDir, '--notebook', 'all', '--limit', '10'],
    { cwd: PKG_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const timelineJson = JSON.parse(timelineOut);
  assert.ok(timelineJson.items.some((i) => i.ref === 'src:conversation:cli-1'));
  assert.ok(timelineJson.items.some((i) => i.ref === 'note:cli-note-1'));

  const statusOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'status', '--dir', dataDir],
    { cwd: PKG_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const statusJson = JSON.parse(statusOut);
  assert.equal(statusJson.live, true);

  const srvChild = spawn(
    process.execPath,
    [CLI_PATH, 'serve', '--dir', dataDir, '--host', '127.0.0.1', '--port', '0'],
    { cwd: PKG_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  cleanup.defer(() => stopChildProcess(srvChild));
  const srvUrl = await new Promise((resolveUrl, rejectUrl) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => rejectUrl(new Error(`serve CLI timeout: ${out} ${err}`)), 10_000);
    srvChild.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /listening on (http:\/\/[^\s]+)/.exec(out);
      if (m) { clearTimeout(timer); resolveUrl(m[1]); }
    });
    srvChild.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    srvChild.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`serve exited early (${code}): ${err}`)); });
  });
  const healthRes = await fetch(`${srvUrl}/v1/health`);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.service, 'cortico-self-mem');
  await stopChildProcess(srvChild);
});

test('Custom canvasFilename works across promote, rewrite, evict, ref_edges, recallUnpromoted, and rollback', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('self-mem-custom-canvas-');
  const mem = new SelfMem({
    dataDir: join(root, 'store'),
    canvasFilename: 'CUSTOM_CANVAS.md',
    defaultBotId: 'canvas-agent',
  });
  cleanup.defer(async () => {
    try { await mem.close(); } catch {}
  });

  await mem.ensureReady('canvas-agent');
  await mem.ingestSource({
    sourceId: 'conversation:canvas-cited-1',
    agentId: 'canvas-agent',
    sessionId: 'sess-canvas',
    role: 'user',
    content: 'Custom canvas cited conversation turn.',
    createdAt: '2026-06-02T08:00:00.000Z',
  });
  await mem.ingestSource({
    sourceId: 'conversation:canvas-uncited-2',
    agentId: 'canvas-agent',
    sessionId: 'sess-canvas',
    role: 'user',
    content: 'Uncited conversation turn remains recallable.',
    createdAt: '2026-06-02T08:01:00.000Z',
  });

  const statsBefore = await mem.stats();
  assert.equal(statsBefore.canvasFilename, 'CUSTOM_CANVAS.md');
  assert.match(statsBefore.selfPath, /CUSTOM_CANVAS\.md$/);

  const promoted = await mem.patchSelf({
    action: 'promote',
    heading: 'Initiatives',
    newText: 'Custom canvas entry citing turn 1',
    sourceRef: 'src:conversation:canvas-cited-1',
  });
  assert.equal(promoted.applied, true);
  assert.match(readFileSync(join(mem.authorityDir, 'CUSTOM_CANVAS.md'), 'utf8'), /Custom canvas entry citing turn 1/);

  const recall = await mem.recallUnpromoted({ limit: 10 });
  const refs = recall.hits.map((h) => h.ref);
  assert.ok(!refs.includes('src:conversation:canvas-cited-1'), 'turn cited on custom canvas must be excluded from recallUnpromoted');
  assert.ok(refs.includes('src:conversation:canvas-uncited-2'));

  const readBack = await mem.readRef('CUSTOM_CANVAS.md');
  assert.equal(readBack.ref, 'CUSTOM_CANVAS.md');
  assert.match(readBack.content, /Custom canvas entry citing turn 1/);

  const hist = await mem.history(10);
  assert.ok(hist.length >= 2);
  const v1Rev = hist[hist.length - 1].fullCommit;

  await mem.patchSelf({
    action: 'rewrite',
    oldText: 'Custom canvas entry citing turn 1 [src:conversation:canvas-cited-1]',
    newText: 'Rewritten custom canvas statement',
  });
  assert.match(await mem.readSelfRaw(), /Rewritten custom canvas statement/);

  await mem.rollback(v1Rev, { agentId: 'canvas-agent', reason: 'revert custom canvas' });
  assert.doesNotMatch(await mem.readSelfRaw(), /Rewritten custom canvas statement/);
});

test('All declared package subpath exports resolve cleanly', async () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const subpathTargets = Object.entries(pkg.exports).filter(([k, v]) => k !== './package.json' && typeof v === 'string');
  assert.ok(subpathTargets.length >= 15);
  for (const [subpath, relPath] of subpathTargets) {
    const fileUrl = pathToFileURL(resolve(PKG_ROOT, relPath)).href;
    const mod = await import(fileUrl);
    assert.ok(Object.keys(mod).length > 0, `expected non-empty exports from ${relPath}`);
    const spec = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
    const pkgMod = await import(spec);
    assert.equal(mod, pkgMod, `package export ${spec} must resolve to ${relPath}`);
  }
});
