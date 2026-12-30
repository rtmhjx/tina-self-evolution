import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  anonymizeInputLabel,
  formatAuditMarkdown,
  redactSensitiveText,
  runAuditReport,
} from '../src/index.mjs';
import {
  formatAuditMarkdown as subFormatAuditMarkdown,
  runAuditReport as subRunAuditReport,
} from 'cortico-self-evo/audit';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const CLI_PATH = join(PKG_ROOT, 'bin', 'self-evo.mjs');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-audit-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

function buildSyntheticDiagnostics(filePath, { baseMs = Date.now() - 900_000 } = {}) {
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const calls = [];
  const usageRows = [];

  const pushCall = (round, tool, args, receipt, failed = false, promptTokens = 36_000 + round * 900) => {
    calls.push({
      ts: iso(round * 10),
      run: 'syn-audit-run-01',
      round,
      seq: 1,
      resp: `resp-aud-${round}`,
      role: 'main',
      tool,
      args,
      receipt,
      failed,
    });
    usageRows.push({
      ts: iso(round * 10),
      run: 'syn-audit-run-01',
      round,
      model: 'deepseek-flash',
      promptTokens,
    });
  };

  for (let r = 1; r <= 24; r++) {
    if (r % 8 === 0) {
      pushCall(r, 'workspace_edit', { path: 'src/worker.mjs', edits: [{ at: '4:ab', new: `const step = ${r};` }] }, 'EDIT src/worker.mjs (1 replacement)');
    } else if (r % 2 === 0) {
      pushCall(r, 'workspace_run', { script: `sed -n '1,40p' src/mod-${r}.mjs` }, 'RUN exit=0 (4ms, 100B)\nexport const ok = true;');
    } else {
      pushCall(r, 'workspace_run', { script: `head -n 20 src/mod-${r}.mjs` }, 'RUN exit=0 (3ms, 80B)\nconst x = 1;');
    }
  }

  // Trigger a failure + bad smell + sensitive synthetic argument marker that must NOT leak into audit output
  pushCall(25, 'workspace_read', { paths: ['secret-folder/missing-marker-xyz.mjs'] }, '[tool failed] WORKSPACE_NOT_FOUND: missing-marker-xyz.mjs', true);
  pushCall(26, 'workspace_run', { script: 'node --invalid-syntax-token-secret-arg' }, 'RUN exit=1 (6ms, 22B)\nSyntaxError', true);
  pushCall(27, 'workspace_job', { action: 'tail', id: 'j-aud-1' }, 'JOB j-aud-1 tail (running, 0B)');
  pushCall(28, 'workspace_job', { action: 'wait', id: 'j-aud-1', wait: 120 }, 'JOB j-aud-1 done exit=0 (9s)');
  pushCall(29, 'workspace_edit', { path: 'src/worker.mjs', edits: [{ at: '8:cd', new: 'export default 1;' }] }, 'EDIT src/worker.mjs (1 replacement)', false, 330_000);

  const payload = {
    kind: 'cortico-diagnostics',
    version: 1,
    exportedAt: iso(400),
    run: { id: 'syn-audit-run-01', taskId: 'case-a' },
    status: { context: { maxTokens: 350_000 } },
    endpoint: { kind: 'openai-responses-compat', spec: { model: 'deepseek-flash' } },
    toolSchemas: [
      { name: 'read_file', owner: { kind: 'persona' } },
      { name: 'write_file', owner: { kind: 'persona' } },
      { name: 'edit_file', owner: { kind: 'persona' } },
      { name: 'append_file', owner: { kind: 'persona' } },
      { name: 'delete_file', owner: { kind: 'persona' } },
      { name: 'move_file', owner: { kind: 'persona' } },
      { name: 'list_files', owner: { kind: 'persona' } },
      { name: 'glob_files', owner: { kind: 'persona' } },
      { name: 'grep_files', owner: { kind: 'persona' } },
      { name: 'save_blob', owner: { kind: 'persona' } },
      { name: 'workspace_read', owner: { kind: 'world', id: 'workspace' } },
      { name: 'workspace_edit', owner: { kind: 'world', id: 'workspace' } },
      { name: 'workspace_write', owner: { kind: 'world', id: 'workspace' } },
      { name: 'workspace_search', owner: { kind: 'world', id: 'workspace' } },
      { name: 'workspace_run', owner: { kind: 'world', id: 'workspace' } },
      { name: 'workspace_job', owner: { kind: 'world', id: 'workspace' } },
    ],
    usage: { rows: usageRows },
    toolcalls: calls,
  };

  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return filePath;
}

function buildSyntheticJsonlDir(dirPath, { baseMs = Date.now() - 600_000 } = {}) {
  mkdirSync(dirPath, { recursive: true });
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();

  const records = [
    { ts: iso(10), run: 'jsonl-run-1', round: 1, resp: 'j1', role: 'main', tool: 'read_file', args: { path: 'notes.md' }, receipt: 'note body', failed: false },
    { ts: iso(20), run: 'jsonl-run-1', round: 2, resp: 'j2', role: 'main', tool: 'workspace_run', args: { script: 'grep -rn "fn" src/' }, receipt: 'RUN exit=0\nsrc/a.mjs:1', failed: false },
    { ts: iso(30), run: 'jsonl-run-1', round: 3, resp: 'j3', role: 'main', tool: 'workspace_run', args: { script: 'head -n 20 src/a.mjs' }, receipt: 'RUN exit=0\nconst a = 1;', failed: false },
    { ts: iso(40), run: 'jsonl-run-1', round: 4, resp: 'j4', role: 'main', tool: 'workspace_read', args: { paths: ['src/a.mjs:1-20'] }, receipt: '1:aa|const a = 1;', failed: false },
    { ts: iso(50), run: 'jsonl-run-1', round: 5, resp: 'j5', role: 'main', tool: 'workspace_run', args: { script: 'npm test' }, receipt: 'RUN exit=1\nfail', failed: true },
  ];
  const usageRows = records.map((r) => ({
    ts: r.ts,
    run: r.run,
    round: r.round,
    model: 'deepseek-flash',
    promptTokens: 30_000,
  }));

  writeFileSync(join(dirPath, 'toolcalls.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  writeFileSync(join(dirPath, 'usage.jsonl'), `${usageRows.map((u) => JSON.stringify(u)).join('\n')}\n`, 'utf8');
  return join(dirPath, 'toolcalls.jsonl');
}

test('subpath export ./audit resolves cleanly and runAuditReport requires input', () => {
  assert.equal(subRunAuditReport, runAuditReport);
  assert.equal(subFormatAuditMarkdown, formatAuditMarkdown);
  assert.throws(() => runAuditReport(), /requires a valid input/i);
  assert.throws(() => runAuditReport({ input: [] }), /requires a valid input/i);

  const res = spawnSync(process.execPath, [CLI_PATH, 'audit', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /No audit input specified/i);
});

test('anonymizeInputLabel and redactSensitiveText strip local paths, credentials, and run slugs', () => {
  const posixPath = ['', 'ho' + 'me', 'synthuser', 'project', 'cortico-diagnostics-r-20260101-120000-abcd-20260101-121000.json'].join('/');
  const winPath = ['C:', 'Us' + 'ers', 'synthuser', 'logs', 'toolcalls.jsonl'].join('\\');
  const dirLike = ['', 'Us' + 'ers', 'synthuser', 'private-run-folder'].join('/');

  const d1 = anonymizeInputLabel(posixPath, 0, 'cortico-diagnostics');
  assert.equal(d1.label, 'cortico-diagnostics-1.json');
  assert.equal(d1.format, 'cortico-diagnostics');

  const d2 = anonymizeInputLabel(winPath, 1, 'toolcalls.jsonl');
  assert.equal(d2.label, 'toolcalls.jsonl');
  assert.equal(d2.format, 'toolcalls.jsonl');

  const d3 = anonymizeInputLabel(dirLike, 2, 'directory');
  assert.equal(d3.label, 'runs-dir-3');
  assert.equal(d3.format, 'runs-directory');

  const syntheticSecretLine = [
    `path=${posixPath}`,
    `win=${winPath}`,
    `mail=${'alice.ops'}@${'example.org'}`,
    `ip=${'192.168'}.42.9`,
    `tok=${'ghp'}_${'A'.repeat(28)}`,
  ].join(' ');
  const cleaned = redactSensitiveText(syntheticSecretLine);
  assert.equal(cleaned.includes('synthuser'), false);
  assert.equal(cleaned.includes('example.org'), false);
  assert.equal(cleaned.includes('192.168'), false);
  assert.equal(cleaned.includes('ghp_'), false);
  assert.ok(cleaned.includes('<redacted-path>'));
  assert.ok(cleaned.includes('<redacted-email>'));
  assert.ok(cleaned.includes('<redacted-ip>'));
  assert.ok(cleaned.includes('<redacted-token>'));
});

test('runAuditReport and formatAuditMarkdown aggregate metrics with full path/privacy redaction', () => {
  const privateNestedDir = join(TEST_TMP, 'secret-owner-folder');
  mkdirSync(privateNestedDir, { recursive: true });
  const diagPath = buildSyntheticDiagnostics(
    join(privateNestedDir, 'cortico-diagnostics-r-20260101-120000-cafe-20260101-121500.json'),
  );

  const report = runAuditReport({ input: diagPath, catalogPath: DEFAULT_CATALOG_PATH });
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.privacy.redacted, true);
  assert.equal(report.privacy.inputPathsStripped, true);
  assert.equal(report.privacy.inputs[0].label, 'cortico-diagnostics-1.json');
  assert.equal(report.privacy.inputs[0].format, 'cortico-diagnostics');

  assert.equal(report.toolSurfaceOverlap.detected, true);
  assert.equal(report.toolSurfaceOverlap.builtinFileToolsCount, 10);
  assert.equal(report.toolSurfaceOverlap.workspaceToolsCount, 6);
  assert.equal(report.toolSurfaceOverlap.hasWorkspaceReadOrSearch, true);

  assert.ok(report.shellGravity.calls >= 18);
  assert.ok(report.shellGravity.maxStreak >= 5);
  assert.equal(report.shellGravity.nudgeTriggersObserved, 0);
  assert.ok(report.topFailingTools.some((t) => t.tool === 'workspace_read' && t.failures === 1));
  assert.ok(report.topFailingTools.some((t) => t.tool === 'workspace_run' && t.failures === 1));
  assert.ok(report.toolsWithSmells.some((t) => t.tool === 'workspace_job' && t.smells.empty_tail_0b === 1));

  assert.ok(report.tokenOverhead.baselineEstTokens > 0);
  assert.ok(report.tokenOverhead.netTokensSaved >= 0);
  assert.equal(report.tokenOverhead.allSalvagePreserved, true);
  assert.ok(report.proposals.proposalCount >= 2);
  assert.equal(report.ablation.triggeredCardCount, 1);
  assert.equal(report.matrix.swapSurvivalPass, true);

  const md = formatAuditMarkdown(report);
  assert.match(md, /^# Cortico Self-Evo Diagnostic Audit Report/m);
  assert.match(md, /## 1\. Executive Health Summary/);
  assert.match(md, /## 2\. Tool Surface Overlap & Shell Gravity/);
  assert.match(md, /## 3\. Top Failing & Smelly Tools/);
  assert.match(md, /## 4\. Token Overhead & Router Latency/);
  assert.match(md, /## 5\. Step 4 Improvement Proposals/);
  assert.match(md, /## 6\. Step 5 Card Ablation Audit/);
  assert.match(md, /## 7\. Step 5 Cross-Model Brain-Swap Matrix/);
  assert.match(md, /## 8\. Privacy & Immutable Guardrails/);

  const serializedJson = JSON.stringify(report);
  for (const leaked of [privateNestedDir, 'secret-owner-folder', 'cafe', 'missing-marker-xyz', 'invalid-syntax-token-secret-arg']) {
    assert.equal(serializedJson.includes(leaked), false, `JSON report leaked sensitive token: ${leaked}`);
    assert.equal(md.includes(leaked), false, `Markdown report leaked sensitive token: ${leaked}`);
  }
});

test('audit supports toolcalls.jsonl + directory inputs and CLI --out / --json', () => {
  const jsonlParent = join(TEST_TMP, 'private-jsonl-parent');
  const jsonlPath = buildSyntheticJsonlDir(jsonlParent);

  const jsonlAudit = runAuditReport({ input: jsonlPath, hours: 24 });
  assert.deepEqual(jsonlAudit.inputFormats, ['toolcalls.jsonl']);
  assert.equal(jsonlAudit.privacy.inputs[0].label, 'toolcalls.jsonl');
  assert.equal(jsonlAudit.toolSurfaceOverlap.detected, true);
  assert.equal(jsonlAudit.shellGravity.calls, 2);
  assert.ok(jsonlAudit.topFailingTools.some((t) => t.tool === 'workspace_run' && t.failures === 1));

  // Directory input anonymizes directory basename to runs-dir-1
  const dirAudit = runAuditReport({ input: jsonlParent });
  assert.equal(dirAudit.privacy.inputs[0].label, 'runs-dir-1');
  assert.equal(JSON.stringify(dirAudit).includes('private-jsonl-parent'), false);

  // CLI audit --out <file> --json writes Markdown to --out and structured JSON to stdout
  const diagPath = buildSyntheticDiagnostics(join(TEST_TMP, 'cli-audit-diag.json'));
  const mdOutPath = join(TEST_TMP, 'out', 'community-report.md');
  const stdoutJson = execFileSync(
    process.execPath,
    [CLI_PATH, 'audit', '--input', diagPath, '--out', mdOutPath, '--hours', '48', '--catalog', DEFAULT_CATALOG_PATH, '--json'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(stdoutJson);
  assert.equal(parsed.overview.swapSurvivalPass, true);
  assert.equal(parsed.privacy.redacted, true);
  assert.ok(existsSync(mdOutPath));
  const writtenMd = readFileSync(mdOutPath, 'utf8');
  assert.match(writtenMd, /^# Cortico Self-Evo Diagnostic Audit Report/m);
  assert.equal(writtenMd.includes(TEST_TMP), false);
});
