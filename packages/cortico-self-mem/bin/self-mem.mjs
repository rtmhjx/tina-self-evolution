#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SelfMem } from '../src/core.mjs';
import { createSelfMemHttpServer } from '../src/http-server.mjs';
import { parseHttpParams } from '../src/api-schema.mjs';

const PACKAGE_META = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  } catch {
    return { name: 'cortico-self-mem', version: '3.5.2-tina.0' };
  }
})();

function printUsage() {
  console.log(`cortico-self-mem CLI (${PACKAGE_META.version})

Usage:
  self-mem <command> [options]

Commands:
  doctor    [--json]
            Check Node >=24, built-in node:sqlite (WAL + FTS5), and git CLI availability.
  bench     [--json] [--rows 10000] [--ledger-writes 200] [--runs 20]
            Run declarative memory microbenchmarks (10k recallUnpromoted + 200 WAL CAS writes).
  search    --query <text> [--dir <path>] [--scope all|notes|talk|work|archive] [--limit 12] [--json]
            Search indexed sources and promoted notes.
  recall    [--dir <path>] [--limit 15] [--scan-limit 300] [--include-automation] [--json]
            Sweep unpromoted source turns not yet cited in notes or SELF.md.
  timeline  [--dir <path>] [--notebook all|daily|ops|watchlist] [--limit 20] [--json]
            Read unified chronological timeline across sources and notes.
  serve         [--dir <path>] [--host 127.0.0.1] [--port 4310] [--token <secret>]
                Start the loopback HTTP server for declarative memory operations.
  compact-index [--dir <path>] [--shared-sources] [--no-vacuum]
                Prune legacy FTS/wide turns and optionally vacuum the recall SQLite index.
  status|backfill|rebuild|shard-receipts [--dir <path>] [--shared-sources]
                Inspect or migrate recall lanes and Git operation receipts.
  help          Show this help output.
`);
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'shared-sources',
  'no-vacuum',
  'allow-insecure-remote',
  'disable-rollback',
  'include-automation',
  'help',
]);

function parseFlags(argv) {
  const positionals = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (arg === '-h') {
      flags.set('h', true);
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { positionals, flags };
}

function defaultDataDir(flags) {
  const raw = flags.get('dir')
    || process.env.SELF_MEM_DIR
    || process.env.CORTICO_SELF_MEM_DIR
    || join(homedir(), '.cortico-self-mem');
  return resolve(String(raw));
}

function openStoreFromFlags(flags, extraOpts = {}) {
  const authorityDir = flags.get('authority-dir') || process.env.SELF_MEM_AUTHORITY_DIR || process.env.CORTICO_SELF_MEM_AUTHORITY_DIR || '';
  const deviceDir = flags.get('device-dir') || process.env.SELF_MEM_DEVICE_DIR || process.env.CORTICO_SELF_MEM_DEVICE_DIR || '';
  const canvasFilename = typeof flags.get('canvas') === 'string' ? flags.get('canvas') : undefined;
  const agentId = typeof flags.get('agent') === 'string' ? flags.get('agent') : 'default-agent';
  const ledgerMode = typeof flags.get('ledger-mode') === 'string' ? flags.get('ledger-mode') : undefined;
  const sharedSourcesDb = flags.has('shared-sources') ? true : undefined;

  return new SelfMem({
    ...(authorityDir && deviceDir
      ? { authorityDir: resolve(String(authorityDir)), deviceDir: resolve(String(deviceDir)) }
      : { dataDir: defaultDataDir(flags) }),
    ...(canvasFilename ? { canvasFilename } : {}),
    ...(ledgerMode ? { ledgerMode } : {}),
    ...(sharedSourcesDb !== undefined ? { sharedSourcesDb } : {}),
    defaultBotId: agentId,
    ...extraOpts,
  });
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function mean(values) {
  if (!values.length) return 0;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Number((sum / values.length).toFixed(3));
}

function hexDigest(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function runDoctor(flags) {
  const json = Boolean(flags.get('json'));
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 24;

  let sqliteOk = false;
  let sqliteWalOk = false;
  let sqliteFts5Ok = false;
  let sqliteError = null;
  const tempDir = mkdtempSync(join(tmpdir(), 'self-mem-doctor-'));
  let db = null;
  try {
    const dbPath = join(tempDir, 'probe.sqlite');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    const walMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
    sqliteWalOk = walMode === 'wal';
    db.exec("CREATE VIRTUAL TABLE fts_probe USING fts5(body); INSERT INTO fts_probe(body) VALUES ('declarative memory core');");
    const hit = db.prepare("SELECT body FROM fts_probe WHERE fts_probe MATCH 'declarative'").get();
    sqliteFts5Ok = hit?.body === 'declarative memory core';
    sqliteOk = sqliteWalOk && sqliteFts5Ok;
  } catch (err) {
    sqliteError = err?.message || String(err);
  } finally {
    try { db?.close(); } catch {}
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  let gitOk = false;
  let gitVersion = null;
  let gitError = null;
  try {
    gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    gitOk = Boolean(gitVersion);
  } catch (err) {
    gitError = err?.message || String(err);
  }

  const ok = nodeOk && sqliteOk && gitOk;
  const result = {
    ok,
    package: `${PACKAGE_META.name}@${PACKAGE_META.version}`,
    nodeVersion: process.version,
    nodeMajor,
    platform: process.platform,
    arch: process.arch,
    checks: {
      nodeGte24: nodeOk,
      sqliteWal: sqliteWalOk,
      sqliteFts5: sqliteFts5Ok,
      gitAvailable: gitOk,
    },
    ...(gitVersion ? { gitVersion } : {}),
    ...(sqliteError ? { sqliteError } : {}),
    ...(gitError ? { gitError } : {}),
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[self-mem doctor] status=${ok ? 'PASS' : 'FAIL'} node=${result.nodeVersion} sqlite_wal=${sqliteWalOk} sqlite_fts5=${sqliteFts5Ok} git="${gitVersion || 'missing'}"`);
  }
  return ok ? 0 : 1;
}

async function runBench(flags) {
  const json = Boolean(flags.get('json'));
  const totalSaidRows = Math.max(100, Number(flags.get('rows')) || 10000);
  const ledgerWrites = Math.max(10, Number(flags.get('ledger-writes')) || 200);
  const benchRuns = Math.max(3, Number(flags.get('runs')) || 20);
  const agentId = 'bench-agent';

  const benchDir = mkdtempSync(join(tmpdir(), 'self-mem-bench-'));
  const mem = new SelfMem({ dataDir: benchDir, defaultBotId: agentId, ledgerMode: 'wal' });

  try {
    await mem.ensureReady(agentId);

    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    const batches = [];
    for (let i = 1; i <= totalSaidRows; i++) {
      batches.push({
        sourceId: `conversation:${hexDigest(`bench-u-${i}`)}`,
        agentId,
        sessionId: `bench-s-${Math.ceil(i / 500)}`,
        channel: i % 3 === 0 ? 'mobile' : 'cortico',
        role: 'user',
        kind: 'conversation',
        content: `Bench turn ${i}: declarative memory calibration sample keyword_${i % 97}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    for (let i = 1; i <= 50; i++) {
      batches.push({
        sourceId: `conversation:${hexDigest(`bench-sys-${i}`)}`,
        agentId,
        sessionId: 'bench-s-sys',
        channel: 'daemon',
        role: 'internal',
        kind: 'event',
        content: `[idle-wake · heartbeat-${i}]`,
        createdAt: new Date(baseMs + (totalSaidRows + i) * 1000).toISOString(),
      });
    }
    for (let i = 0; i < batches.length; i += 1000) {
      await mem.shared.appendSources(batches.slice(i, i + 1000));
    }
    await mem._syncDerivedIndex();

    const unpromotedHeadCount = 50;
    const noteUpper = Math.max(unpromotedHeadCount + 1, totalSaidRows - 10);
    for (let start = unpromotedHeadCount + 1; start <= noteUpper; start += 100) {
      const end = Math.min(noteUpper, start + 99);
      const refs = [];
      for (let j = start; j <= end; j++) {
        refs.push(`src:conversation:${hexDigest(`bench-u-${j}`).slice(0, 12)}`);
      }
      await mem.addNote({
        noteId: `bench-note-${start}`,
        title: `Bench note ${start}-${end}`,
        content: `Promoted turns ${start}..${end}`,
        refs,
        agentId,
      });
    }

    const bmRefs = [];
    for (let j = noteUpper + 1; j <= Math.min(totalSaidRows, noteUpper + 5); j++) {
      bmRefs.push(`src:conversation:${hexDigest(`bench-u-${j}`).slice(0, 12)}`);
    }
    if (bmRefs.length) {
      await mem.addBookmark({
        bookmarkId: 'bm-bench-tail',
        title: 'Bench bookmark tail',
        content: 'Bookmark cited turns',
        refs: bmRefs,
        status: 'watching',
        agentId,
      });
    }

    const canvasStart = Math.min(totalSaidRows, noteUpper + 6);
    const canvasRefs = [];
    for (let j = canvasStart; j <= totalSaidRows; j++) {
      canvasRefs.push(`[src:conversation:${hexDigest(`bench-u-${j}`).slice(0, 12)}]`);
    }
    if (canvasRefs.length) {
      await mem.patchSelf({
        action: 'promote',
        heading: 'Initiatives',
        newText: `Bench canvas refs ${canvasRefs.join(' ')}`,
        agentId,
      });
    }

    await mem._syncDerivedIndex();
    const headHitCursorIso = new Date(baseMs + (unpromotedHeadCount + 1) * 1000).toISOString();

    await mem.recallUnpromoted({ limit: 20, excludeAutomation: true, beforeCreatedAt: headHitCursorIso });
    const recallHeadDurations = [];
    let lastHeadRes = null;
    for (let r = 0; r < benchRuns; r++) {
      const t0 = performance.now();
      lastHeadRes = await mem.recallUnpromoted({
        limit: 20,
        excludeAutomation: true,
        beforeCreatedAt: headHitCursorIso,
      });
      recallHeadDurations.push(performance.now() - t0);
    }

    const tWorst0 = performance.now();
    const worstRes = await mem.recallUnpromoted({ limit: 20, excludeAutomation: true });
    const worstScanMs = Number((performance.now() - tWorst0).toFixed(3));

    const secNames = ['sec-0', 'sec-1', 'sec-2', 'sec-3', 'sec-4'];
    const ledgerDurations = [];
    for (let i = 0; i < ledgerWrites; i++) {
      const secName = secNames[i % secNames.length];
      const curSec = await mem.readLedgerSection({ agentId, section: secName });
      const t0 = performance.now();
      await mem.setLedgerSection({
        agentId,
        section: secName,
        body: `Checkpoint iteration ${i} status=ok`,
        expectedVersion: curSec.version,
        commandId: `bench-cas-${i}`,
      });
      ledgerDurations.push(performance.now() - t0);
    }

    const report = {
      ok: true,
      package: `${PACKAGE_META.name}@${PACKAGE_META.version}`,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      recallUnpromoted: {
        totalSaidRows,
        unpromotedTailRows: unpromotedHeadCount,
        iterations: benchRuns,
        returned: lastHeadRes?.hits?.length ?? 0,
        scanned: lastHeadRes?.scanned ?? 0,
        headHitP50Ms: percentile(recallHeadDurations, 50),
        headHitP95Ms: percentile(recallHeadDurations, 95),
        headHitAvgMs: mean(recallHeadDurations),
        headHitMaxMs: percentile(recallHeadDurations, 100),
        fullScanMs: worstScanMs,
        fullScanReturned: worstRes?.hits?.length ?? 0,
        fullScanScanned: worstRes?.scanned ?? 0,
      },
      ledgerWalCas: {
        writes: ledgerWrites,
        sections: secNames.length,
        p50Ms: percentile(ledgerDurations, 50),
        p95Ms: percentile(ledgerDurations, 95),
        avgMs: mean(ledgerDurations),
        maxMs: percentile(ledgerDurations, 100),
      },
    };

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `[self-mem bench] recallUnpromoted (${totalSaidRows} rows): headHit p50=${report.recallUnpromoted.headHitP50Ms}ms p95=${report.recallUnpromoted.headHitP95Ms}ms (fullScan=${worstScanMs}ms) | ` +
        `window_ledgers CAS (${ledgerWrites} writes): p50=${report.ledgerWalCas.p50Ms}ms p95=${report.ledgerWalCas.p95Ms}ms`,
      );
    }
    return 0;
  } finally {
    await mem.close().catch(() => {});
    rmSync(benchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function runSearch(flags) {
  const query = typeof flags.get('query') === 'string'
    ? flags.get('query')
    : (typeof flags.get('q') === 'string' ? flags.get('q') : '');
  const mem = openStoreFromFlags(flags);
  try {
    const args = {
      query,
      scope: typeof flags.get('scope') === 'string' ? flags.get('scope') : 'all',
      limit: flags.has('limit') ? Number(flags.get('limit')) : 12,
      ...(typeof flags.get('channel') === 'string' ? { channel: flags.get('channel') } : {}),
      ...(typeof flags.get('filter-agent') === 'string' ? { agentId: flags.get('filter-agent') } : {}),
    };
    const res = await mem.search(args);
    console.log(JSON.stringify(res, null, 2));
    return 0;
  } finally {
    await mem.close();
  }
}

async function runRecall(flags) {
  const mem = openStoreFromFlags(flags);
  try {
    const args = {
      limit: flags.has('limit') ? Number(flags.get('limit')) : 15,
      scanLimit: flags.has('scan-limit') ? Number(flags.get('scan-limit')) : 300,
      excludeAutomation: !flags.has('include-automation'),
      ...(typeof flags.get('channel') === 'string' ? { channel: flags.get('channel') } : {}),
      ...(typeof flags.get('filter-agent') === 'string' ? { agentId: flags.get('filter-agent') } : {}),
    };
    const res = await mem.recallUnpromoted(args);
    console.log(JSON.stringify(res, null, 2));
    return 0;
  } finally {
    await mem.close();
  }
}

async function runTimeline(flags) {
  const mem = openStoreFromFlags(flags);
  try {
    const sp = new URLSearchParams();
    for (const key of ['notebook', 'limit', 'since', 'until', 'channel']) {
      if (typeof flags.get(key) === 'string') sp.set(key, String(flags.get(key)));
    }
    const parsed = parseHttpParams('timeline', { searchParams: sp });
    const res = await mem.timeline(parsed);
    console.log(JSON.stringify(res, null, 2));
    return 0;
  } finally {
    await mem.close();
  }
}

async function runServe(flags) {
  const dataDir = defaultDataDir(flags);
  const authorityDir = typeof flags.get('authority-dir') === 'string' ? flags.get('authority-dir') : (process.env.SELF_MEM_AUTHORITY_DIR || '');
  const deviceDir = typeof flags.get('device-dir') === 'string' ? flags.get('device-dir') : (process.env.SELF_MEM_DEVICE_DIR || '');
  const host = typeof flags.get('host') === 'string' ? flags.get('host') : (process.env.SELF_MEM_HOST || '127.0.0.1');
  const port = Number(flags.get('port') ?? process.env.SELF_MEM_PORT ?? 4310);
  const token = typeof flags.get('token') === 'string' ? flags.get('token') : (process.env.SELF_MEM_TOKEN || '');
  const canvasFilename = typeof flags.get('canvas') === 'string' ? flags.get('canvas') : undefined;
  const ledgerMode = typeof flags.get('ledger-mode') === 'string' ? flags.get('ledger-mode') : undefined;

  const srv = createSelfMemHttpServer({
    ...(authorityDir && deviceDir ? { authorityDir: resolve(authorityDir), deviceDir: resolve(deviceDir) } : { dataDir }),
    ...(canvasFilename ? { canvasFilename } : {}),
    ...(ledgerMode ? { ledgerMode } : {}),
    token,
    allowInsecureRemote: flags.has('allow-insecure-remote'),
    sharedSourcesDb: flags.has('shared-sources'),
  });
  const info = await srv.listen(port, host);
  console.log(`[cortico-self-mem] HTTP server listening on ${info.url}`);
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return 0;
}

async function runAdmin(cmd, flags) {
  const mem = openStoreFromFlags(flags, { recall: { backfillBudgetMs: 0 } });
  try {
    await mem.ensureReady();
    if (cmd === 'status') {
      console.log(JSON.stringify(mem.recallStatus(), null, 2));
      return 0;
    }
    if (cmd === 'compact-index') {
      const vacuum = !flags.has('no-vacuum');
      console.log(JSON.stringify(await mem.compactIndex({ vacuum }), null, 2));
      return 0;
    }
    if (cmd === 'shard-receipts') {
      console.log(JSON.stringify(await mem.shared.shardOperationReceipts(), null, 2));
      return 0;
    }
    const started = Date.now();
    let step = cmd === 'rebuild'
      ? await mem.rebuildRecallLanes({ budgetMs: 2000 })
      : await mem.backfillRecallLanes({ budgetMs: 2000 });
    while (!step.done) {
      step = await mem.backfillRecallLanes({ budgetMs: 2000 });
    }
    console.log(JSON.stringify({ ...mem.recallStatus(), seconds: Number(((Date.now() - started) / 1000).toFixed(1)) }, null, 2));
    return 0;
  } finally {
    await mem.close();
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseFlags(argv);
  const cmd = (positionals[0] || 'help').toLowerCase();

  if (cmd === 'help' || flags.has('help') || flags.has('h')) {
    printUsage();
    return 0;
  }
  if (cmd === 'doctor') return runDoctor(flags);
  if (cmd === 'bench') return await runBench(flags);
  if (cmd === 'search') return await runSearch(flags);
  if (cmd === 'recall') return await runRecall(flags);
  if (cmd === 'timeline') return await runTimeline(flags);
  if (cmd === 'serve') return await runServe(flags);
  if (['status', 'backfill', 'rebuild', 'compact-index', 'shard-receipts'].includes(cmd)) {
    return await runAdmin(cmd, flags);
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  return 2;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isMain) {
  runCli().then((code) => {
    if (typeof code === 'number' && code !== 0) process.exitCode = code;
  }).catch((err) => {
    console.error(`[self-mem] ${err?.message || err}`);
    process.exitCode = 1;
  });
}
