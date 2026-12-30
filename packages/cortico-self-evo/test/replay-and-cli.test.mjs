import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatReplayTerminal, runShadowReplay } from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(PKG_ROOT, 'bin', 'self-evo.mjs');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-replay-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('replay engine runs end-to-end on synthetic multi-stream toolcalls + usage logs with CRLF and lookahead salvage', () => {
  mkdirSync(join(TEST_TMP, 'primary', 'r-syn-1'), { recursive: true });
  mkdirSync(join(TEST_TMP, 'worker', 'r-syn-2'), { recursive: true });

  const now = Date.now();
  const iso = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();

  const primaryCalls = [
    {
      ts: iso(-300),
      activeTools: ['world_operator', 'workspace_edit', 'workspace_read'],
      run: 'r-syn-1',
      round: 1,
      resp: 'resp_1',
      role: 'main',
      tool: 'world_operator',
      args: { action: 'call', id: 'search', tool: 'web_search', args: { q: 'test' } },
      receipt: '{"ok":false,"errorCode":"ERR_WORLD_NOT_MOUNTED","message":"mount first"}',
      failed: true,
    },
    {
      ts: iso(-290),
      activeTools: ['world_operator', 'workspace_edit', 'workspace_read'],
      run: 'r-syn-1',
      round: 2,
      resp: 'resp_2',
      role: 'main',
      tool: 'world_operator',
      args: { action: 'exec', id: 'search', tool: 'web_search', args: { q: 'test' } },
      receipt: '{"ok":true}',
    },
    {
      ts: iso(-200),
      activeTools: ['world_operator', 'workspace_edit', 'workspace_read'],
      run: 'r-syn-1',
      round: 3,
      resp: 'resp_3',
      role: 'main',
      tool: 'workspace_edit',
      args: { path: 'app.mjs', edits: [{ at: '10:aa', new: 'x' }] },
      receipt: '[tool failed] WORKSPACE_EDIT_ANCHOR_MISMATCH: anchor 10:aa mismatch',
      failed: true,
    },
    {
      ts: iso(-190),
      activeTools: ['world_operator', 'workspace_edit', 'workspace_read'],
      run: 'r-syn-1',
      round: 4,
      resp: 'resp_4',
      role: 'main',
      tool: 'workspace_read',
      args: { paths: ['app.mjs:1-30'] },
      receipt: '1:aa|const x = 1;',
    },
  ];
  // Write with CRLF to test cross-platform line endings
  writeFileSync(
    join(TEST_TMP, 'primary', 'r-syn-1', 'toolcalls.jsonl'),
    primaryCalls.map((c) => JSON.stringify(c)).join('\r\n') + '\r\n',
  );

  const primaryUsage = [
    { ts: iso(-300), run: 'r-syn-1', round: 1, model: 'deepseek-flash', promptTokens: 42_000 },
    { ts: iso(-290), run: 'r-syn-1', round: 2, model: 'deepseek-flash', promptTokens: 43_000 },
    { ts: iso(-200), run: 'r-syn-1', round: 3, model: 'gpt-4.1', promptTokens: 80_000 },
    { ts: iso(-190), run: 'r-syn-1', round: 4, model: 'gpt-4.1', promptTokens: 82_000 },
  ];
  writeFileSync(
    join(TEST_TMP, 'primary-usage.jsonl'),
    primaryUsage.map((u) => JSON.stringify(u)).join('\r\n') + '\r\n',
  );

  const workerCalls = [
    {
      ts: iso(-100),
      run: 'r-syn-2',
      round: 1,
      resp: 'resp_w1',
      role: 'main',
      tool: 'workspace_run',
      args: { script: 'systemctl --user is-active$u.service' },
      receipt: 'RUN exit=1 (12ms, 20B)\nFailed',
    },
    {
      ts: iso(-90),
      run: 'r-syn-2',
      round: 2,
      resp: 'resp_w2',
      role: 'main',
      tool: 'workspace_run',
      args: { script: 'systemctl --user is-active $u.service' },
      receipt: 'RUN exit=0 (10ms, 6B)\nactive',
    },
  ];
  writeFileSync(
    join(TEST_TMP, 'worker', 'r-syn-2', 'toolcalls.jsonl'),
    workerCalls.map((c) => JSON.stringify(c)).join('\n') + '\n',
  );
  writeFileSync(
    join(TEST_TMP, 'worker-usage.jsonl'),
    [
      { ts: iso(-100), run: 'r-syn-2', round: 1, model: 'deepseek-flash', promptTokens: 30_000 },
      { ts: iso(-90), run: 'r-syn-2', round: 2, model: 'deepseek-flash', promptTokens: 31_000 },
    ].map((u) => JSON.stringify(u)).join('\n') + '\n',
  );

  const report = runShadowReplay({
    hours: 24,
    nowMs: now,
    streamDirs: { primary: join(TEST_TMP, 'primary'), worker: join(TEST_TMP, 'worker') },
    usageFiles: { primary: join(TEST_TMP, 'primary-usage.jsonl'), worker: join(TEST_TMP, 'worker-usage.jsonl') },
  });

  assert.equal(report.summary.filesScanned, 2);
  assert.equal(report.summary.totalCallsScanned, 6);
  assert.equal(report.summary.totalRoundsSimulated, 6);
  assert.equal(report.summary.shadowTriggeredRounds, 2);
  assert.equal(report.summary.strongClearGatedRounds, 0);
  assert.equal(report.summary.preFlightSalvageableHits, 0);
  assert.equal(report.summary.errorChannelRecoveries, 0);
  assert.equal(report.latencyMs.samples, 6);
  assert.ok(Number.isFinite(report.latencyMs.p95Ms) && report.latencyMs.p95Ms >= 0);
  assert.ok(Number.isFinite(report.latencyMs.p50Ms) && report.latencyMs.p50Ms < 2.0);

  const text = formatReplayTerminal(report);
  assert.match(text, /影子回放报告/);
  assert.match(text, /world-operator-mount-discipline/);
});

test('replay engine natively parses standard Cortico WebUI cortico-diagnostics JSON exports', () => {
  const diagPath = join(TEST_TMP, 'cortico-diagnostics-synthetic.json');
  const baseTs = Date.now() - 86_400_000 * 10; // 10 days ago, verifying explicit --input ignores wall-clock 24h cutoff
  const iso = (offsetSec) => new Date(baseTs + offsetSec * 1000).toISOString();

  const syntheticDiagnostics = {
    kind: 'cortico-diagnostics',
    version: 1,
    exportedAt: iso(300),
    run: { id: 'r-synthetic-diag-01' },
    status: { context: { maxTokens: 128000, softRatio: 0.85 } },
    endpoint: {
      name: 'default-endpoint',
      kind: 'openai-responses-compat',
      spec: { model: 'deepseek-flash', thinking: true },
    },
    toolSchemas: [
      { name: 'read_file', owner: { kind: 'persona' }, parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      { name: 'workspace_read', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } },
      { name: 'workspace_edit', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { path: { type: 'string' }, edits: { type: 'array' } }, required: ['path', 'edits'] } },
      { name: 'workspace_run', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { script: { type: 'string' } } } },
      { name: 'workspace_job', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { action: { type: 'string' }, id: { type: 'string' } }, required: ['action'] } },
      { name: 'world_operator', owner: { kind: 'world', id: 'world-operator' }, parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } },
      { name: 'end_turn', owner: { kind: 'persona' }, parameters: { type: 'object', properties: {} } },
    ],
    usage: {
      rows: [
        { ts: iso(10), run: 'r-synthetic-diag-01', round: 1, model: 'deepseek-flash', promptTokens: 45_000 },
        { ts: iso(20), run: 'r-synthetic-diag-01', round: 2, model: 'deepseek-flash', promptTokens: 60_000 },
        { ts: iso(30), run: 'r-synthetic-diag-01', round: 3, model: 'deepseek-flash', promptTokens: 95_000 },
        { ts: iso(40), run: 'r-synthetic-diag-01', round: 4, model: 'deepseek-flash', promptTokens: 112_000 },
      ],
    },
    toolcalls: [
      {
        ts: iso(10),
        run: 'r-synthetic-diag-01',
        round: 1,
        seq: 1,
        resp: 'resp-diag-1',
        role: 'main',
        tool: 'workspace_read',
        args: { paths: ['missing/file.mjs'] },
        receipt: '[tool failed] WORKSPACE_NOT_FOUND: missing/file.mjs',
        failed: true,
      },
      {
        ts: iso(20),
        run: 'r-synthetic-diag-01',
        round: 2,
        seq: 2,
        resp: 'resp-diag-2',
        role: 'main',
        tool: 'workspace_run',
        args: { script: 'node -e "console.log(1)"' },
        receipt: 'RUN exit=0 (8ms, 2B)\n1',
        failed: null,
      },
      {
        ts: iso(30),
        run: 'r-synthetic-diag-01',
        round: 3,
        seq: 3,
        resp: 'resp-diag-3',
        role: 'main',
        tool: 'workspace_job',
        args: { action: 'tail', id: 'j-1' },
        receipt: 'JOB j-1 (running, 0B)',
        failed: null,
      },
      {
        ts: iso(40),
        run: 'r-synthetic-diag-01',
        round: 4,
        seq: 4,
        resp: 'resp-diag-4',
        role: 'main',
        tool: 'workspace_run',
        args: { script: 'false' },
        receipt: 'RUN exit=1 (3ms, 0B)',
        failed: null,
      },
    ],
  };

  writeFileSync(diagPath, JSON.stringify(syntheticDiagnostics, null, 2), 'utf8');

  const report = runShadowReplay({ input: diagPath });
  assert.deepEqual(report.inputFormats, ['cortico-diagnostics']);
  assert.equal(report.windowHours, null);
  assert.equal(report.summary.filesScanned, 1);
  assert.equal(report.summary.totalCallsScanned, 4);
  assert.equal(report.summary.totalRoundsSimulated, 4);
  assert.equal(report.summary.failedCallsObserved, 2);
  assert.equal(report.summary.shadowTriggeredRounds, 1);
  assert.ok(report.byModel.some((m) => m.modelFamily === 'deepseek-flash'));
  assert.ok(report.byReflex.some((r) => r.reflexId === 'builtin-vs-workspace-read-guard'));

  // CLI replay & observe against cortico-diagnostics JSON
  const cliReplayOut = execFileSync(process.execPath, [CLI_PATH, 'replay', '--input', diagPath, '--json'], { encoding: 'utf8' });
  const cliReplayJson = JSON.parse(cliReplayOut);
  assert.equal(cliReplayJson.summary.totalCallsScanned, 4);

  const cliObsOut = execFileSync(process.execPath, [CLI_PATH, 'observe', '--input', diagPath, '--json'], { encoding: 'utf8' });
  const cliObsJson = JSON.parse(cliObsOut);
  assert.ok(cliObsJson.summary.trackedPairs > 0);
  assert.ok(cliObsJson.summary.totalShadowTriggers > 0);
});

test('CLI commands lint, bench, and observe --demo execute cleanly with --json and zero JIT flakiness', () => {
  const lintOut = execFileSync(process.execPath, [CLI_PATH, 'lint', '--json'], { encoding: 'utf8' });
  const lintJson = JSON.parse(lintOut);
  assert.equal(lintJson.ok, true);
  assert.equal(lintJson.errorCount, 0);
  assert.equal(lintJson.warningCount, 0);

  const benchOut = execFileSync(process.execPath, [CLI_PATH, 'bench', '--rounds', '2000', '--warmup', '400', '--json'], { encoding: 'utf8' });
  const benchJson = JSON.parse(benchOut);
  assert.equal(benchJson.rounds, 2000);
  assert.equal(benchJson.slaPass, true);
  assert.ok(benchJson.p95Ms < 2.0);

  const demoOut = execFileSync(process.execPath, [CLI_PATH, 'observe', '--demo', '--json'], { encoding: 'utf8' });
  const demoJson = JSON.parse(demoOut);
  assert.ok(demoJson.summary.trackedPairs >= 2);
});
