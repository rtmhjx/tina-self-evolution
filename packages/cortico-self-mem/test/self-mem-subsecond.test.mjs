import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  SelfMem,
  clearGitLogCache,
} from '../src/core.mjs';
import { createCleanup } from './_helpers.mjs';

function gitOut(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test('Subsec ①: incremental _materializeDelta keeps authority & replica worktrees/indexes 100% clean across addNote/patchSelf/updateLedger, and falls back to full _materialize on external/cross-process divergence or delta error', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('subsec-mat-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  const mem1 = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'main-agent',
    sharedSourcesDb: true,
    syncWorkspaces: true,
  });
  cleanup.defer(async () => { try { await mem1.close(); } catch {} });
  await mem1.ensureReady('main-agent');

  let fullMatCalls = 0;
  let deltaMatCalls = 0;
  const origFull = mem1.shared._materialize.bind(mem1.shared);
  const origDelta = mem1.shared._materializeDelta.bind(mem1.shared);
  mem1.shared._materialize = async (...args) => {
    fullMatCalls++;
    return origFull(...args);
  };
  mem1.shared._materializeDelta = async (...args) => {
    deltaMatCalls++;
    return origDelta(...args);
  };

  const assertRepoCleanAndAligned = (expectedHead) => {
    const actualHead = gitOut(authorityDir, ['rev-parse', 'HEAD']);
    if (expectedHead) assert.equal(actualHead, expectedHead);
    assert.equal(mem1.shared.materializedHead, actualHead, 'materializedHead must match authority HEAD');
    assert.equal(
      gitOut(authorityDir, ['status', '--porcelain', '--untracked-files=all']),
      '',
      'authority git status --porcelain must be empty',
    );
    assert.equal(
      gitOut(authorityDir, ['diff-index', 'HEAD']),
      '',
      'authority default .git/index must match HEAD tree bit-for-bit',
    );
    const wsDir = join(deviceDir, 'workspaces', 'main-agent');
    assert.equal(gitOut(wsDir, ['rev-parse', 'HEAD']), actualHead, 'bot workspace HEAD must match authority HEAD');
    assert.equal(gitOut(wsDir, ['symbolic-ref', 'HEAD']), 'refs/heads/main', 'bot workspace HEAD must stay on branch main');
    assert.equal(
      gitOut(wsDir, ['status', '--porcelain', '--untracked-files=all']),
      '',
      'bot workspace git status --porcelain must be empty',
    );
    return actualHead;
  };

  // 1) Sequential same-parent writes: addNote -> patchSelf (promote + rewrite with extraEntry) -> updateLedger
  const note1 = await mem1.addNote({
    noteId: 'subsec-note-alpha',
    title: 'Alpha v1',
    content: 'Alpha disk body v1 SUBSEC_ALPHA_V1',
  });
  assert.equal(fullMatCalls, 0, 'same-parent addNote must not run full read-tree --reset -u');
  assert.equal(deltaMatCalls, 1, 'same-parent addNote must run _materializeDelta exactly once');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-note-alpha.md'), 'utf8'), /SUBSEC_ALPHA_V1/);
  assert.equal(note1.previousRev, null);

  await mem1.patchSelf({
    action: 'promote',
    heading: '亚秒级验证',
    newText: '第一版常驻认知条目',
    reason: 'subsec promote test',
  });
  const patchRewrite = await mem1.patchSelf({
    action: 'rewrite',
    oldText: '第一版常驻认知条目',
    newText: '第二版常驻认知条目（含演进卡）',
    reason: 'subsec rewrite test',
  });
  assert.equal(fullMatCalls, 0, 'patchSelf with extraEntries must also use incremental _materializeDelta');
  assert.equal(deltaMatCalls, 3);
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'SELF.md'), 'utf8'), /第二版常驻认知条目（含演进卡）/);
  const revEntryId = patchRewrite.revisionNoteRef.replace(/^note:/, '');
  assert.equal(existsSync(join(authorityDir, 'entries', `${revEntryId}.md`)), true);

  const ledgerRes = await mem1.updateLedger({
    agentId: 'main-agent',
    mode: 'replace',
    newText: '# Subsec 任务小账本\n- 增量物化正常\n',
    summary: 'init subsec ledger',
  });
  assert.equal(ledgerRes.changed, true);
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 4);
  assertRepoCleanAndAligned(ledgerRes.fullCommit);
  assert.equal(
    readFileSync(join(authorityDir, 'bots', 'main-agent', 'LEDGER.md'), 'utf8'),
    '# Subsec 任务小账本\n- 增量物化正常\n',
  );

  // Update existing note & verify previousRev tracking remains intact
  const note1v2 = await mem1.addNote({
    noteId: 'subsec-note-alpha',
    title: 'Alpha v2',
    content: 'Alpha disk body v2 SUBSEC_ALPHA_V2',
  });
  assert.equal(note1v2.previousRev, note1.commitId);
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 5);
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-note-alpha.md'), 'utf8'), /SUBSEC_ALPHA_V2/);

  // Idempotent operation replay when materializedHead === HEAD must trigger 0 extra materializations
  const opId = 'subsec-idempotent-op-1';
  const fixedTs = '2026-12-10T00:30:00.000Z';
  await mem1.addNote({ noteId: 'subsec-idem', title: 'Idem', content: 'Idem content', createdAt: fixedTs, operationId: opId });
  const fullBeforeReplay = fullMatCalls;
  const deltaBeforeReplay = deltaMatCalls;
  await mem1.addNote({ noteId: 'subsec-idem', title: 'Idem', content: 'Idem content', createdAt: fixedTs, operationId: opId });
  assert.equal(fullMatCalls, fullBeforeReplay, 'replayed operation at current HEAD must skip full _materialize');
  assert.equal(deltaMatCalls, deltaBeforeReplay, 'replayed operation must not re-commit');

  // 2) Cross-process / second-instance write advances authority HEAD so mem1.shared.materializedHead !== parent
  const mem2 = new SelfMem({
    authorityDir,
    deviceDir: join(root, 'replica-2'),
    defaultBotId: 'worker-beta',
    sharedSourcesDb: true,
  });
  cleanup.defer(async () => { try { await mem2.close(); } catch {} });
  await mem2.ensureReady('worker-beta');
  await mem2.addNote({
    noteId: 'subsec-cross-proc-note',
    title: 'Cross Process Note',
    content: 'Written by mem2 SUBSEC_CROSS_PROC',
    agentId: 'worker-beta',
  });

  const headAfterMem2 = gitOut(authorityDir, ['rev-parse', 'HEAD']);
  assert.notEqual(
    mem1.shared.materializedHead,
    headAfterMem2,
    'mem1 materializedHead is now stale relative to mem2 commit',
  );

  // Next write on mem1 sees materializedHead !== parent -> falls back to full _materialize exactly once (not twice!)
  const fullBeforeFallback = fullMatCalls;
  const deltaBeforeFallback = deltaMatCalls;
  await mem1.addNote({
    noteId: 'subsec-after-cross',
    title: 'After Cross',
    content: 'Written by mem1 after cross-process advance SUBSEC_AFTER_CROSS',
  });
  assert.equal(
    fullMatCalls - fullBeforeFallback,
    1,
    'stale materializedHead must fall back to full _materialize exactly once (and _receipt must NOT double-call it)',
  );
  assert.equal(deltaMatCalls, deltaBeforeFallback, 'must not use _materializeDelta when materializedHead !== parent');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-cross-proc-note.md'), 'utf8'), /SUBSEC_CROSS_PROC/);
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-after-cross.md'), 'utf8'), /SUBSEC_AFTER_CROSS/);

  // 3) Direct external git commit on authority + dirty untracked/modified file recovery via fallback
  writeFileSync(join(authorityDir, 'entries', 'subsec-ext-cli.md'), [
    '---',
    JSON.stringify({
      id: 'subsec-ext-cli',
      level: 'L1',
      entryKind: 'memo',
      title: 'External CLI Commit',
      refs: [],
      updatedBy: 'cli',
      status: 'normal',
      createdAt: '2026-12-10T01:00:00.000Z',
    }, null, 2),
    '---',
    'Committed externally via git CLI SUBSEC_EXT_CLI',
  ].join('\n'));
  execFileSync('git', ['-C', authorityDir, 'add', 'entries/subsec-ext-cli.md'], { windowsHide: true });
  execFileSync('git', [
    '-C', authorityDir,
    '-c', 'user.name=ext',
    '-c', 'user.email=ext@localhost',
    'commit', '-q', '-m', 'external cli commit',
  ], { windowsHide: true });

  const fullBeforeExt = fullMatCalls;
  await mem1.updateLedger({
    agentId: 'main-agent',
    mode: 'append',
    newText: '- 跨进程回退校验通过\n',
  });
  assert.equal(fullMatCalls - fullBeforeExt, 1, 'external git commit must trigger single full _materialize fallback');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-ext-cli.md'), 'utf8'), /SUBSEC_EXT_CLI/);

  // 4) Error inside _materializeDelta (e.g. bad pathspec) & empty paths both safely fall back to full _materialize
  writeFileSync(join(authorityDir, 'entries', 'subsec-note-alpha.md'), 'corrupted working tree file before fallback\n');
  const fullBeforeErrDelta = fullMatCalls;
  const currentHead = gitOut(authorityDir, ['rev-parse', 'HEAD']);
  await mem1.shared._materializeDelta(currentHead, ['entries/__nonexistent_pathspec_triggers_fallback__.md']);
  assert.equal(fullMatCalls - fullBeforeErrDelta, 1, 'failed delta checkout must fall back to full _materialize');
  assertRepoCleanAndAligned(currentHead);
  assert.match(readFileSync(join(authorityDir, 'entries', 'subsec-note-alpha.md'), 'utf8'), /SUBSEC_ALPHA_V2/);

  const fullBeforeEmptyDelta = fullMatCalls;
  await mem1.shared._materializeDelta(currentHead, []);
  assert.equal(fullMatCalls - fullBeforeEmptyDelta, 1);
  assertRepoCleanAndAligned(currentHead);
});

test('Subsec ②: call-count & freshness contract — zero double _materialize, zero _syncDerivedIndex on non-index reads/ledger writes, single post-write sync on addNote/addBookmark/patchSelf, parallel readRef(note:), and 100% fresh readRef(src:)/search', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('subsec-counts-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  // Verify cold-start initialization via a syncIndex:false method still initializes & runs initial _syncDerivedIndex once
  const mem = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'main-agent',
    sharedSourcesDb: true,
  });
  cleanup.defer(async () => { try { await mem.close(); } catch {} });

  let syncCalls = 0;
  let fullMatCalls = 0;
  let deltaMatCalls = 0;
  const origSync = mem._syncDerivedIndex.bind(mem);
  const origFullMat = mem.shared._materialize.bind(mem.shared);
  const origDeltaMat = mem.shared._materializeDelta.bind(mem.shared);
  mem._syncDerivedIndex = async (...args) => {
    syncCalls++;
    return origSync(...args);
  };
  mem.shared._materialize = async (...args) => {
    fullMatCalls++;
    return origFullMat(...args);
  };
  mem.shared._materializeDelta = async (...args) => {
    deltaMatCalls++;
    return origDeltaMat(...args);
  };

  // Cold-start via readLedger() -> initializes once (syncCalls === 1)
  const initialLedger = await mem.readLedger({ agentId: 'main-agent' });
  assert.equal(initialLedger.ok, true);
  assert.equal(syncCalls, 1, 'cold start must still run initial _syncDerivedIndex once');

  const resetCounters = () => {
    syncCalls = 0;
    fullMatCalls = 0;
    deltaMatCalls = 0;
  };

  // 1) addNote: 1 _syncDerivedIndex (post-write only), 0 full _materialize, 1 _materializeDelta, immediately searchable
  resetCounters();
  const nRes = await mem.addNote({
    noteId: 'subsec-count-note',
    title: 'Count Note',
    content: 'Unique token SUBSEC_COUNT_NOTE_BODY',
  });
  assert.equal(syncCalls, 1, 'addNote must invoke _syncDerivedIndex exactly once (after commit)');
  assert.equal(fullMatCalls, 0, 'addNote on aligned parent must invoke full _materialize 0 times');
  assert.equal(deltaMatCalls, 1, 'addNote on aligned parent must invoke _materializeDelta 1 time');

  // 2) addBookmark: 1 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  const bmRes = await mem.addBookmark({
    bookmarkId: 'bm-subsec-watch',
    title: 'Watch item',
    content: 'Bookmark watch token SUBSEC_BM_TOKEN',
    status: 'watching',
  });
  assert.equal(bmRes.ref, 'note:bm-subsec-watch');
  assert.equal(syncCalls, 1, 'addBookmark must invoke _syncDerivedIndex exactly once');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 3) patchSelf: 1 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  await mem.patchSelf({
    action: 'promote',
    heading: 'Count Check',
    newText: 'Canvas line SUBSEC_CANVAS_LINE',
    reason: 'verify single sync on patchSelf',
  });
  assert.equal(syncCalls, 1, 'patchSelf must invoke _syncDerivedIndex exactly once');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 4) updateLedger / patchLedger: 0 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  await mem.updateLedger({
    agentId: 'main-agent',
    mode: 'replace',
    newText: '# Ledger fast write\n- zero index sync\n',
  });
  assert.equal(syncCalls, 0, 'updateLedger must not trigger _syncDerivedIndex');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 5) Non-index reads: readLedger, readSelfRaw, headCommit, history, readRef(note:/bookmark:/L1:/bot:/guide/seed/SELF.md)
  resetCounters();
  const [rLedger, rSelfRaw, rHead, rHist, rNote, rBm, rL1, rBot, rGuide, rSeed, rCanvas] = await Promise.all([
    mem.readLedger({ agentId: 'main-agent' }),
    mem.readSelfRaw(),
    mem.headCommit(),
    mem.history(5),
    mem.readRef('note:subsec-count-note'),
    mem.readRef('bookmark:bm-subsec-watch'),
    mem.readRef('L1:subsec-count-note'),
    mem.readRef('bot:main-agent'),
    mem.readRef('ref:guide'),
    mem.readRef('ref:seed'),
    mem.readRef('SELF.md'),
  ]);
  assert.equal(syncCalls, 0, 'all Git-only read paths must invoke _syncDerivedIndex 0 times');
  assert.match(rLedger.content, /zero index sync/);
  assert.match(rSelfRaw, /SUBSEC_CANVAS_LINE/);
  assert.equal(typeof rHead, 'string');
  assert.ok(rHist.length >= 2);
  assert.match(rNote.content, /SUBSEC_COUNT_NOTE_BODY/);
  assert.ok(rNote.revisions.length >= 1);
  assert.equal(rBm.bookmarkStatus, 'watching');
  assert.equal(rL1.ref, 'note:subsec-count-note');
  assert.equal(rBot.exists, true);
  assert.equal(rGuide.type, 'guide');
  assert.equal(rSeed.type, 'seed');
  assert.equal(rCanvas.type, 'self');

  // 6) Verify parallel execution in readRef('note:...') at HEAD & exact NOT_FOUND semantics
  clearGitLogCache();
  let inFlightReadEntry = false;
  let overlappedWithReadEntry = false;
  const origReadEntry = mem.shared.readEntry.bind(mem.shared);
  mem.shared.readEntry = async (...args) => {
    inFlightReadEntry = true;
    try {
      await new Promise((r) => setTimeout(r, 25));
      return await origReadEntry(...args);
    } finally {
      inFlightReadEntry = false;
    }
  };
  try {
    // Warm check: gitLogFileAsync starts before awaiting readEntry completion
    const p = mem.readRef('note:subsec-count-note');
    await new Promise((r) => setTimeout(r, 5));
    overlappedWithReadEntry = inFlightReadEntry;
    const parallelOut = await p;
    assert.equal(overlappedWithReadEntry, true);
    assert.equal(parallelOut.ref, 'note:subsec-count-note');
    assert.ok(parallelOut.revisions.length >= 1);
  } finally {
    mem.shared.readEntry = origReadEntry;
  }

  await assert.rejects(
    () => mem.readRef('note:does-not-exist-subsec'),
    (err) => err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => mem.readRef('note:does-not-exist-subsec', { rev: nRes.commitId }),
    (err) => err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => mem.readRef('   '),
    (err) => err.code === 'EMPTY_REF',
  );

  // 7) Freshness guarantee for readRef('src:...') and search() when new L0 sources or external notes arrive
  await mem.shared.appendSources([
    {
      sourceId: 'conversation:subsec-raw-1',
      agentId: 'main-agent',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'user',
      content: 'First neighbor turn SUBSEC_NEIGHBOR_1',
      createdAt: '2026-12-10T02:00:00.000Z',
    },
    {
      sourceId: 'conversation:subsec-raw-2',
      agentId: 'main-agent',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'assistant',
      content: 'Second target turn SUBSEC_TARGET_2',
      createdAt: '2026-12-10T02:00:01.000Z',
    },
  ], { sync: false });

  resetCounters();
  const srcRead = await mem.readRef('src:conversation:subsec-raw-2', { includeNeighbors: 2 });
  assert.equal(syncCalls, 1, 'readRef(src:...) must sync derived index so source_turns neighbors are fresh');
  assert.equal(srcRead.content, 'Second target turn SUBSEC_TARGET_2');
  assert.equal(srcRead.neighbors.length, 1);
  assert.equal(srcRead.neighbors[0].ref, 'src:conversation:subsec-raw-1');

  // Fallback bare sourceId without src: prefix must also sync
  await mem.shared.appendSources([
    {
      sourceId: 'conversation:subsec-raw-3',
      agentId: 'main-agent',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'user',
      content: 'Third bare source turn SUBSEC_BARE_3',
      createdAt: '2026-12-10T02:00:02.000Z',
    },
  ], { sync: false });
  resetCounters();
  const bareRead = await mem.readRef('conversation:subsec-raw-3', { includeNeighbors: 2 });
  assert.equal(syncCalls, 1, 'bare sourceId fallback in readRef must also sync derived index');
  assert.equal(bareRead.neighbors.length, 2);

  const noteSearch = await mem.search({ query: 'SUBSEC_COUNT_NOTE_BODY', scope: 'notes' });
  assert.equal(noteSearch.hits.length, 1);
  assert.equal(noteSearch.hits[0].ref, 'note:subsec-count-note');

  const rawSearch = await mem.search({ query: 'SUBSEC_BARE_3', scope: 'raw' });
  assert.equal(rawSearch.hits.length, 1);
  assert.equal(rawSearch.hits[0].ref, 'src:conversation:subsec-raw-3');
});

test('Subsec (3): realistic >=1,200 entries + .operations benchmark (2,500+ tracked files) verifies bounded git subprocesses & subsecond latency', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('subsec-bench-');
  const ENTRY_COUNT = 1250;

  // Seed an authority repository with 1,250 entries + 1,250 .operations (2,500+ tracked files) once
  const templateDir = join(root, 'template');
  const templateAuthDir = join(templateDir, 'authority');
  const seedMem = new SelfMem({
    authorityDir: templateAuthDir,
    deviceDir: join(templateDir, 'replica'),
    defaultBotId: 'main-agent',
    sharedSourcesDb: true,
  });
  cleanup.defer(async () => { try { await seedMem.close(); } catch {} });
  await seedMem.ensureReady('main-agent');
  mkdirSync(join(templateAuthDir, 'entries'), { recursive: true });
  mkdirSync(join(templateAuthDir, '.operations'), { recursive: true });
  for (let i = 0; i < ENTRY_COUNT; i++) {
    const id = `sample-entry-${String(i).padStart(4, '0')}`;
    const body = [
      '---',
      JSON.stringify({
        id,
        level: 'L1',
        entryKind: 'memo',
        title: `Sample Entry ${i}`,
        refs: [],
        updatedBy: 'main-agent',
        operationId: `sample-op-${i}`,
        status: 'normal',
        createdAt: '2026-12-10T00:00:00.000Z',
      }, null, 2),
      '---',
      `Realistic memo payload for entry ${i} simulating production authority working tree scale.`,
      '',
    ].join('\n');
    writeFileSync(join(templateAuthDir, 'entries', `${id}.md`), body);
    writeFileSync(join(templateAuthDir, '.operations', `sample-op-${String(i).padStart(4, '0')}.json`), `{"id":"${id}"}\n`);
  }
  execFileSync('git', ['-C', templateAuthDir, 'add', '.'], { windowsHide: true });
  execFileSync('git', [
    '-C', templateAuthDir,
    '-c', 'user.name=bench-setup',
    '-c', 'user.email=bench@localhost',
    'commit', '-q', '-m', `seed ${ENTRY_COUNT} entries and operations`,
  ], { windowsHide: true });
  await seedMem.shared.appendSources([
    {
      sourceId: 'conversation:bench-src-1',
      agentId: 'main-agent',
      sessionId: 's-bench',
      channel: 'cortico',
      role: 'user',
      content: 'Bench source turn',
      createdAt: '2026-12-10T00:01:00.000Z',
    },
  ], { sync: false });
  await seedMem.close();

  let gitSpawnCount = 0;
  const origSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function patchedSpawn(options) {
    if (options?.file && /(?:^|[\\/])git(?:\.exe)?$/i.test(String(options.file))) {
      gitSpawnCount++;
    }
    return origSpawn.call(this, options);
  };
  cleanup.defer(() => {
    ChildProcess.prototype.spawn = origSpawn;
  });

  clearGitLogCache();
  const runDir = join(root, 'run-opt');
  const authorityDir = join(runDir, 'authority');
  const deviceDir = join(runDir, 'replica');
  cpSync(templateAuthDir, authorityDir, { recursive: true });
  const mem = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'main-agent',
    sharedSourcesDb: true,
    syncWorkspaces: true,
  });
  cleanup.defer(async () => { try { await mem.close(); } catch {} });
  let optStats;
  try {
    await mem.ensureReady('main-agent');

    // Warm 1 write so filesystem caches & git index stat cache are primed
    await mem.addNote({ noteId: 'warm-note', title: 'Warm', content: 'Warm note body' });
    await mem.patchLedger({ agentId: 'main-agent', mode: 'replace', newText: '# Bench Ledger warm\n- step warm\n' });

    const measure = async (iters, fn) => {
      const times = [];
      const gitCounts = [];
      for (let i = 0; i < iters; i++) {
        gitSpawnCount = 0;
        const t0 = performance.now();
        await fn(i);
        times.push(performance.now() - t0);
        gitCounts.push(gitSpawnCount);
      }
      return {
        medianMs: Number(median(times).toFixed(2)),
        medianGitSpawns: median(gitCounts),
      };
    };

    const addNote = await measure(5, (i) =>
      mem.addNote({ noteId: `bench-note-${i}`, title: `Bench ${i}`, content: `Bench note content ${i}` }),
    );
    const updateLedger = await measure(5, (i) =>
      mem.patchLedger({ agentId: 'main-agent', mode: 'replace', newText: `# Bench Ledger ${i}\n- step ${i}\n` }),
    );
    const readRefNoteCold = await measure(5, (i) => {
      clearGitLogCache();
      return mem.readRef(`note:bench-note-${i}`);
    });
    for (let i = 0; i < 5; i++) await mem.readRef(`note:bench-note-${i}`);
    const readRefNoteWarm = await measure(5, (i) => mem.readRef(`note:bench-note-${i}`));
    const readLedger = await measure(5, () => mem.readLedger({ agentId: 'main-agent' }));

    const wsDir = join(deviceDir, 'workspaces', 'main-agent');
    assert.equal(gitOut(wsDir, ['rev-parse', 'HEAD']), gitOut(authorityDir, ['rev-parse', 'HEAD']));

    optStats = { addNote, updateLedger, readRefNoteCold, readRefNoteWarm, readLedger };
  } finally {
    await mem.close();
  }

  t.diagnostic(`Scale Benchmark (${ENTRY_COUNT} entries + ${ENTRY_COUNT} ops = ${ENTRY_COUNT * 2}+ files): ${JSON.stringify(optStats)}`);

  // Bounded git subprocess assertions (amortized constant cost regardless of tree depth)
  assert.ok(optStats.addNote.medianGitSpawns <= 18, `expected addNote git spawns <= 18, got ${optStats.addNote.medianGitSpawns}`);
  assert.ok(optStats.updateLedger.medianGitSpawns <= 16, `expected updateLedger git spawns <= 16, got ${optStats.updateLedger.medianGitSpawns}`);
  assert.equal(optStats.readRefNoteCold.medianGitSpawns, 2, `expected cold readRef(note:...) to spawn 2 git commands, got ${optStats.readRefNoteCold.medianGitSpawns}`);
  assert.equal(optStats.readRefNoteWarm.medianGitSpawns, 1, `expected warm readRef(note:...) to spawn 1 git command, got ${optStats.readRefNoteWarm.medianGitSpawns}`);
  assert.equal(optStats.readLedger.medianGitSpawns, 1, `expected readLedger to spawn 1 git command, got ${optStats.readLedger.medianGitSpawns}`);

  // Subsecond / bounded-latency assertions (scaled on Windows where git.exe startup is ~30-60ms vs ~2ms on Linux)
  const isWin = process.platform === 'win32';
  const writeCeilingMs = isWin ? 2500 : 1000;
  const readLedgerCeilingMs = isWin ? 350 : 100;
  const warmMarginMs = isWin ? 50 : 5;
  assert.ok(optStats.addNote.medianMs < writeCeilingMs, `expected addNote medianMs (${optStats.addNote.medianMs}) < ${writeCeilingMs}ms`);
  assert.ok(optStats.updateLedger.medianMs < writeCeilingMs, `expected updateLedger medianMs (${optStats.updateLedger.medianMs}) < ${writeCeilingMs}ms`);
  assert.ok(
    optStats.readRefNoteWarm.medianMs <= optStats.readRefNoteCold.medianMs + warmMarginMs,
    `expected warm readRef (${optStats.readRefNoteWarm.medianMs}ms) <= cold readRef (${optStats.readRefNoteCold.medianMs}ms) + ${warmMarginMs}ms`,
  );
  assert.ok(optStats.readLedger.medianMs < readLedgerCeilingMs, `expected readLedger medianMs (${optStats.readLedger.medianMs}) < ${readLedgerCeilingMs}ms`);
});
