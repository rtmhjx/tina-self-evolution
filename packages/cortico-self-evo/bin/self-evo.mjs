#!/usr/bin/env node
// Cross-platform CLI entrypoint for cortico-self-evo:
//   self-evo review --input <request.json|-> [--require-scope] [--json]
//   self-evo lint    [--catalog <path>] [--extra-catalog <path>] [--contracts <path>] [--diagnostics <path>] [--json]
//   self-evo replay  [--input <path>] [--hours <n>] [--stream <name>] [--catalog <path>] [--extra-catalog <path>] [--db <path>] [--json]
//   self-evo observe [--db <path>] [--input <path>] [--hours <n>] [--model <name>] [--catalog <path>] [--extra-catalog <path>] [--demo] [--json]
//   self-evo propose --input <path> [--catalog <path>] [--extra-catalog <path>] [--hours <n>] [--out <file>] [--json]
//   self-evo compare --input <path> --baseline-catalog <file> --candidate-catalog <file> [--hours <n>] [--min-token-reduction <n>] [--respect-baseline-cooldowns] [--json]
//   self-evo ablate  --input <path> [--catalog <file>] [--extra-catalog <path>] [--hours <n>] [--out <file>] [--json]
//   self-evo matrix  --input <path> [--catalog <file>] [--extra-catalog <path>] [--profiles <list>] [--hours <n>] [--out <file>] [--json]
//   self-evo trial   --input <path> [--proposal-id <id> | --auto-first] [--catalog <file>] [--candidate-catalog <file>] [--target-catalog <file>] [--db <sqlite>] [--out <file>] [--json]
//   self-evo ledger  [--db <sqlite>] [--status <all|registered|accepted|rolled_back>] [--json]
//   self-evo audit   --input <path> [--catalog <path>] [--extra-catalog <path>] [--hours <n>] [--profiles <list>] [--out <report.md>] [--json]
//   self-evo bench   [--rounds 2000] [--warmup 400] [--catalog <path>] [--extra-catalog <path>] [--json]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import pkg from '../package.json' with { type: 'json' };
import { reviewStep4 } from '../src/step4/review.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EvoLedger,
  ReflexRouter,
  ReflexStore,
  buildCandidateFromProposal,
  buildDemoReport,
  buildLiveObservabilityReport,
  buildObservabilityReport,
  compareCatalogs,
  formatAblationTerminal,
  formatAuditMarkdown,
  formatCompareTerminal,
  formatLedgerTerminal,
  formatModelMatrixTerminal,
  formatObservabilityTerminal,
  formatProposalsTerminal,
  formatReplayTerminal,
  formatTrialTerminal,
  lintCatalogFile,
  loadCatalogFiles,
  percentile,
  proposeImprovements,
  runAblationAudit,
  runAuditReport,
  runModelSwapMatrix,
  runShadowReplay,
} from '../src/index.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const flags = {
    json: false,
    demo: false,
    autoFirst: false,
    strictAccept: false,
    hours: null,
    stream: 'all',
    rounds: 2000,
    warmup: 400,
    catalog: DEFAULT_CATALOG_PATH,
    extraCatalogs: [],
    baselineCatalog: DEFAULT_CATALOG_PATH,
    candidateCatalog: DEFAULT_CATALOG_PATH,
    explicitCandidateCatalog: null,
    targetCatalog: null,
    contracts: null,
    diagnostics: null,
    inputs: [],
    db: null,
    model: null,
    out: null,
    proposalId: null,
    profiles: null,
    ledgerStatus: 'all',
    minTokenReduction: 60,
    respectBaselineCooldowns: 'auto',
    noCooldowns: false,
  };
  for (let i = cmd === 'help' ? 0 : 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') flags.json = true;
    else if (a === '--demo') flags.demo = true;
    else if (a === '--auto-first') flags.autoFirst = true;
    else if (a === '--strict-accept') flags.strictAccept = true;
    else if (a === '--no-cooldowns') flags.noCooldowns = true;
    else if (a === '--respect-baseline-cooldowns') flags.respectBaselineCooldowns = true;
    else if (a === '--hours' && args[i + 1]) flags.hours = Number(args[++i]);
    else if (a === '--stream' && args[i + 1]) flags.stream = args[++i];
    else if (a === '--rounds' && args[i + 1]) flags.rounds = Number(args[++i]);
    else if (a === '--warmup' && args[i + 1]) flags.warmup = Number(args[++i]);
    else if (a === '--min-token-reduction' && args[i + 1]) flags.minTokenReduction = Number(args[++i]);
    else if (a === '--catalog' && args[i + 1]) flags.catalog = resolve(args[++i]);
    else if (a === '--extra-catalog' && args[i + 1]) flags.extraCatalogs.push(resolve(args[++i]));
    else if (a === '--baseline-catalog' && args[i + 1]) flags.baselineCatalog = resolve(args[++i]);
    else if (a === '--candidate-catalog' && args[i + 1]) {
      const p = resolve(args[++i]);
      flags.candidateCatalog = p;
      flags.explicitCandidateCatalog = p;
    } else if (a === '--target-catalog' && args[i + 1]) flags.targetCatalog = resolve(args[++i]);
    else if (a === '--contracts' && args[i + 1]) flags.contracts = resolve(args[++i]);
    else if (a === '--diagnostics' && args[i + 1]) flags.diagnostics = resolve(args[++i]);
    else if ((a === '--input' || a === '-i') && args[i + 1]) flags.inputs.push(resolve(args[++i]));
    else if (a === '--db' && args[i + 1]) flags.db = resolve(args[++i]);
    else if (a === '--model' && args[i + 1]) flags.model = args[++i];
    else if (a === '--proposal-id' && args[i + 1]) flags.proposalId = args[++i];
    else if (a === '--profiles' && args[i + 1]) flags.profiles = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--status' && args[i + 1]) flags.ledgerStatus = args[++i];
    else if ((a === '--out' || a === '-o') && args[i + 1]) flags.out = resolve(args[++i]);
    else if (a === '-h' || a === '--help') return { cmd: 'help', flags };
  }
  return { cmd, flags };
}

function runBench({ catalogPath, extraCatalogs = [], rounds = 2000, warmup = 400 }) {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFiles([catalogPath, ...extraCatalogs], 'bench'));
  const router = new ReflexRouter(store);

  const frames = [
    {
      modelFamily: 'fixture-a',
      modelTier: 'weak',
      wireFormat: 'openai-json',
      userText: '修改 src/app.mjs 锚点并运行脚本测试',
      lastTool: 'workspace_edit',
      activeTools: ['workspace_edit', 'workspace_read'],
      targetPaths: ['src/app.mjs'],
      ctxRatio: 0.45,
    },
    {
      modelFamily: 'fixture-b',
      modelTier: 'strong',
      wireFormat: 'openai-responses',
      userText: '继续执行验证命令',
      lastTool: 'workspace_run',
      activeTools: ['workspace_run'],
      ctxRatio: 0.32,
    },
    {
      modelFamily: 'fixture-c',
      modelTier: 'strong',
      wireFormat: 'anthropic-messages',
      userText: '重读锚点再修改',
      lastTool: 'workspace_edit',
      lastErrorCode: 'WORKSPACE_EDIT_ANCHOR_MISMATCH',
      activeTools: ['workspace_edit', 'workspace_read'],
      ctxRatio: 0.38,
    },
    {
      modelFamily: 'fixture-a',
      modelTier: 'weak',
      wireFormat: 'openai-responses',
      userText: '检查后台作业并按需挂载动态算子',
      lastTool: 'workspace_job',
      badSmells: ['empty_tail_0b'],
      activeTools: ['workspace_job', 'world_operator'],
      ctxRatio: 0.88,
      dupStreak: 1,
    },
  ];

  // Steady-state JIT warmup before latency sampling
  const warmupCount = Math.max(0, Number.isFinite(warmup) ? warmup : 400);
  for (let w = 0; w < warmupCount; w++) {
    router.route(frames[w % frames.length]);
  }

  const latencies = [];
  let triggered = 0;
  let gated = 0;
  for (let i = 0; i < rounds; i++) {
    const res = router.route(frames[i % frames.length]);
    latencies.push(res.latencyMs);
    if (res.selected.length > 0) triggered += 1;
    if (res.suppressed.some((s) => s.reason === 'strong-clear-zero-gate')) gated += 1;
  }

  store.close();
  const p50Ms = percentile(latencies, 0.50);
  const p95Ms = percentile(latencies, 0.95);
  const p99Ms = percentile(latencies, 0.99);
  const maxMs = latencies.length ? +Math.max(...latencies).toFixed(4) : 0;

  return {
    rounds,
    warmup: warmupCount,
    triggered,
    gated,
    p50Ms,
    p95Ms,
    p99Ms,
    maxMs,
    slaTargetMs: 2.0,
    slaPass: p95Ms < 2.0,
  };
}

function resolveDefaultReplayInputs(inputs) {
  if (inputs.length > 0) return inputs;
  const envInput = process.env.SELF_EVO_INPUT || process.env.CORTICO_RUNS_DIR;
  if (envInput && existsSync(envInput)) return [resolve(envInput)];
  const localDefault = resolve(process.cwd(), 'data', 'runs');
  if (existsSync(localDefault)) return [localDefault];
  return [];
}

function emitMissingInputError(subcmd, isJson) {
  const msg = `No ${subcmd} input specified. Pass --input <cortico-diagnostics.json|toolcalls.jsonl|runsDir> (or set SELF_EVO_INPUT).`;
  if (isJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  else console.error(msg);
  process.exitCode = 2;
}

function writeOutIfRequested(outPath, payload) {
  if (!outPath) return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

// Read exactly one supplied request. In particular, never consult the
// replay input defaults or accept an ignored/typoed scope or output flag.
function runReview(args) {
  let input;
  let requireScope = false;
  const json = args.includes('--json');
  const reject = error => {
    if (json) console.log(JSON.stringify({ ok: false, error }));
    else console.error(error);
    process.exitCode = 2;
  };
  const usage = 'Usage: self-evo review --input <request.json|-> [--require-scope] [--json]';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--require-scope') requireScope = true;
    else if (arg === '--json') continue;
    else if ((arg === '--input' || arg === '-i') && !input) {
      input = args[++i];
      if (!input || (input.startsWith('-') && input !== '-')) return reject(usage);
    } else return reject(usage);
  }
  if (!input) return reject(usage);
  let request;
  try {
    request = JSON.parse(readFileSync(input === '-' ? 0 : input, 'utf8'));
  } catch {
    return reject('Expected one readable Step 4 JSON request.');
  }
  try {
    console.log(JSON.stringify(reviewStep4(request, { requireScope }), null, json ? 0 : 2));
  } catch (error) {
    // Preserve validation guidance without echoing file contents or paths.
    return reject(error instanceof TypeError ? error.message : 'Invalid Step 4 request.');
  }
}

const { cmd, flags } = parseArgs(process.argv);

if (['--version', '-v'].includes(process.argv[2])) {
  console.log(pkg.version);
} else if (cmd === 'review') {
  runReview(process.argv.slice(3));
} else if (cmd === 'lint') {
  const report = await lintCatalogFile(flags.catalog, {
    extraCatalogPaths: flags.extraCatalogs,
    contractsPath: flags.contracts,
    diagnosticsPath: flags.diagnostics,
  });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== cortico-self-evo Schema Lint ===');
    console.log(`Catalog: ${report.catalogPath}`);
    console.log(`Contracts Source: ${report.source} | Schema Hash: ${report.schemaHash}`);
    console.log(`Tools: ${report.contractsSummary.toolCount} | Known Error Codes: ${report.contractsSummary.totalKnownCodes}`);
    console.log(`Checked Reflexes: ${report.checkedReflexes} | Errors: ${report.errorCount} | Warnings: ${report.warningCount} | Status: ${report.ok ? 'PASS' : 'FAIL'}`);
    for (const e of report.errors) console.log(`  [ERROR] ${e.kind} (${e.reflexId}): ${e.message}`);
    for (const w of report.warnings) console.log(`  [WARN]  ${w.kind} (${w.reflexId}): ${w.message}`);
  }
  process.exitCode = report.ok ? 0 : 1;
} else if (cmd === 'replay') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('replay', flags.json);
  } else {
    const report = runShadowReplay({
      input: resolvedInputs,
      hours: flags.hours,
      stream: flags.stream,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      dbPath: flags.db || ':memory:',
      persistShadowToStore: Boolean(flags.db),
      respectCooldowns: !flags.noCooldowns,
    });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatReplayTerminal(report));
  }
} else if (cmd === 'observe') {
  let report;
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (flags.demo) {
    report = buildDemoReport();
  } else if (flags.db || resolvedInputs.length > 0) {
    report = buildLiveObservabilityReport({
      dbPath: flags.db,
      input: resolvedInputs.length > 0 ? resolvedInputs : null,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      hours: flags.hours,
      stream: flags.stream,
      modelFamily: flags.model,
    });
  } else {
    const emptyStore = new ReflexStore(':memory:');
    emptyStore.seedCatalog(loadCatalogFiles([flags.catalog, ...flags.extraCatalogs], 'observe'));
    report = buildObservabilityReport(emptyStore, { modelFamily: flags.model });
    emptyStore.close();
  }
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatObservabilityTerminal(report));
} else if (cmd === 'propose') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('propose', flags.json);
  } else {
    const report = proposeImprovements({
      stream: flags.stream,
      input: resolvedInputs,
      hours: flags.hours,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      respectCooldowns: !flags.noCooldowns,
    });
    writeOutIfRequested(flags.out, report);
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatProposalsTerminal(report));
      if (flags.out) console.log(`\nWritten JSON proposals to ${flags.out}`);
    }
  }
} else if (cmd === 'compare') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('compare', flags.json);
  } else {
    const report = compareCatalogs({
      stream: flags.stream,
      input: resolvedInputs,
      hours: flags.hours,
      baselineCatalogPath: flags.baselineCatalog,
      candidateCatalogPath: flags.candidateCatalog,
      minTokenReductionPct: flags.minTokenReduction,
      respectBaselineCooldowns: flags.respectBaselineCooldowns,
    });
    writeOutIfRequested(flags.out, report);
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatCompareTerminal(report));
    process.exitCode = report.acceptance.overallPass ? 0 : 1;
  }
} else if (cmd === 'ablate') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('ablate', flags.json);
  } else {
    const report = runAblationAudit({
      stream: flags.stream,
      input: resolvedInputs,
      hours: flags.hours,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      respectCooldowns: !flags.noCooldowns,
    });
    writeOutIfRequested(flags.out, report);
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatAblationTerminal(report));
  }
} else if (cmd === 'matrix') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('matrix', flags.json);
  } else {
    const report = runModelSwapMatrix({
      stream: flags.stream,
      input: resolvedInputs,
      hours: flags.hours,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      profiles: flags.profiles ?? undefined,
      respectCooldowns: !flags.noCooldowns,
    });
    writeOutIfRequested(flags.out, report);
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatModelMatrixTerminal(report));
    process.exitCode = report.swapSurvivalPass ? 0 : 1;
  }
} else if (cmd === 'trial') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('trial', flags.json);
  } else {
    try {
      const proposalReport = proposeImprovements({
        stream: flags.stream,
        input: resolvedInputs,
        hours: flags.hours,
        catalogPath: flags.catalog,
        extraCatalogPaths: flags.extraCatalogs,
        respectCooldowns: !flags.noCooldowns,
      });

      let chosenProposal = null;
      if (flags.proposalId) {
        chosenProposal = proposalReport.proposals.find((p) => p.id === flags.proposalId) || null;
        if (!chosenProposal) {
          throw new Error(`Proposal "${flags.proposalId}" not found among ${proposalReport.proposalCount} generated proposals.`);
        }
      } else if (!flags.explicitCandidateCatalog) {
        chosenProposal = proposalReport.proposals.find(
          (p) => p.guardrails?.offlineTrialAllowed && !p.guardrails?.protectedRedline && (p.suggestedPatch?.reflexId || p.target?.reflexId),
        ) || null;
        if (!chosenProposal && !flags.explicitCandidateCatalog) {
          throw new Error('No offline-trial proposal found in input trajectory; pass --proposal-id or --candidate-catalog.');
        }
      }

      const baseCatalog = flags.extraCatalogs.length > 0
        ? { schemaVersion: 2, reflexes: loadCatalogFiles([flags.catalog, ...flags.extraCatalogs], 'trial-base') }
        : null;

      let candidateCatalog = null;
      if (!flags.explicitCandidateCatalog) {
        candidateCatalog = buildCandidateFromProposal(baseCatalog ?? flags.catalog, chosenProposal);
      }

      const ledger = new EvoLedger(flags.db || ':memory:');
      try {
        const registered = ledger.registerTrial({
          stream: flags.stream,
          proposal: chosenProposal,
          ...(baseCatalog ? { baselineCatalog: baseCatalog } : { baselineCatalogPath: flags.catalog }),
          ...(flags.explicitCandidateCatalog
            ? { candidateCatalogPath: flags.explicitCandidateCatalog }
            : { candidateCatalog }),
          targetCatalogPath: flags.targetCatalog,
          prediction: chosenProposal?.prediction,
          rollbackThresholds: chosenProposal?.prediction?.rollbackThreshold,
        });

        const evaluated = ledger.evaluateTrial({
          stream: flags.stream,
          trialId: registered.trialId,
          inputPath: resolvedInputs,
          hours: flags.hours,
        });
        const ledgerSummary = ledger.exportLedgerJson().summary;
        const payload = { ...evaluated, ledgerSummary };

        writeOutIfRequested(flags.out, payload);
        if (flags.json) console.log(JSON.stringify(payload, null, 2));
        else console.log(formatTrialTerminal(evaluated));

        if (flags.strictAccept && evaluated.status !== 'accepted') {
          process.exitCode = 1;
        }
      } finally {
        ledger.close();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (flags.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      else console.error(msg);
      process.exitCode = 1;
    }
  }
} else if (cmd === 'ledger') {
  const ledger = new EvoLedger(flags.db || ':memory:');
  try {
    const report = ledger.exportLedgerJson({ status: flags.ledgerStatus });
    writeOutIfRequested(flags.out, report);
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatLedgerTerminal(report));
  } finally {
    ledger.close();
  }
} else if (cmd === 'audit') {
  const resolvedInputs = resolveDefaultReplayInputs(flags.inputs);
  if (resolvedInputs.length === 0) {
    emitMissingInputError('audit', flags.json);
  } else {
    const report = runAuditReport({
      input: resolvedInputs,
      hours: flags.hours,
      stream: flags.stream,
      catalogPath: flags.catalog,
      extraCatalogPaths: flags.extraCatalogs,
      profiles: flags.profiles ?? undefined,
      respectCooldowns: !flags.noCooldowns,
    });
    const markdown = formatAuditMarkdown(report);
    if (flags.out) {
      mkdirSync(dirname(flags.out), { recursive: true });
      if (flags.json && flags.out.toLowerCase().endsWith('.json')) {
        writeFileSync(flags.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      } else {
        writeFileSync(flags.out, `${markdown.trimEnd()}\n`, 'utf8');
      }
    }
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(markdown);
      if (flags.out) console.log(`Written Markdown audit report to ${flags.out}`);
    }
  }
} else if (cmd === 'bench') {
  const res = runBench({
    catalogPath: flags.catalog,
    extraCatalogs: flags.extraCatalogs,
    rounds: flags.rounds,
    warmup: flags.warmup,
  });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log('=== cortico-self-evo ReflexRouter Hot-Path Benchmark ===');
    console.log(`Rounds: ${res.rounds} (warmup=${res.warmup}) | Triggered: ${res.triggered} | Strong-Clear Gated: ${res.gated}`);
    console.log(`Latency: p50=${res.p50Ms}ms | p95=${res.p95Ms}ms | p99=${res.p99Ms}ms | max=${res.maxMs}ms | SLA(<2ms p95): ${res.slaPass ? 'PASS' : 'FAIL'}`);
  }
  process.exitCode = res.slaPass ? 0 : 1;
} else {
  console.log([
    'cortico-self-evo CLI (v' + pkg.version + ')',
    '',
    'Commands:',
    '  review  --input <request.json|-> [--require-scope] [--json]',
    '  lint    [--catalog <path>] [--extra-catalog <path>] [--contracts <path>] [--diagnostics <path>] [--json]',
    '  replay  --input <diagnostics.json|toolcalls.jsonl|dir> [--hours <n>] [--catalog <path>] [--extra-catalog <path>] [--db <path>] [--json]',
    '  observe [--db <path>] [--input <path>] [--hours <n>] [--model <name>] [--catalog <path>] [--extra-catalog <path>] [--demo] [--json]',
    '  propose --input <diagnostics.json|toolcalls.jsonl|dir> [--catalog <path>] [--extra-catalog <path>] [--hours <n>] [--out <file>] [--json]',
    '  compare --input <diagnostics.json|toolcalls.jsonl|dir> --baseline-catalog <file> --candidate-catalog <file> [--min-token-reduction <n>] [--json]',
    '  ablate  --input <diagnostics.json|toolcalls.jsonl|dir> [--catalog <file>] [--extra-catalog <path>] [--out <file>] [--json]',
    '  matrix  --input <diagnostics.json|toolcalls.jsonl|dir> [--catalog <file>] [--profiles weak/...,mid/...,strong/...] [--out <file>] [--json]',
    '  trial   --input <diagnostics.json|toolcalls.jsonl|dir> [--proposal-id <id> | --auto-first] [--db <sqlite>] [--candidate-catalog <file>] [--json]',
    '  ledger  [--db <sqlite>] [--status <all|registered|accepted|rolled_back>] [--json]',
    '  audit   --input <diagnostics.json|toolcalls.jsonl|dir> [--catalog <path>] [--extra-catalog <path>] [--hours <n>] [--out <report.md>] [--json]',
    '  bench   [--rounds 2000] [--warmup 400] [--catalog <path>] [--extra-catalog <path>] [--json]',
  ].join('\n'));
}
