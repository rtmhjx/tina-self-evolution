#!/usr/bin/env node
/** Read only counts in the selected deployment. No fallback to environment paths or run logs. */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { memoryOptions, reflexDb, reviewDb } from '../packages/cortico-bot-coo/src/tina-paths.ts';

const usage = 'node scripts/tina-state.mjs memory|evolution|review --data-dir <deployment-data-directory>';
const memory = `
  SELECT (SELECT COUNT(*) FROM indexed_entries) AS noteCount,
    MAX((SELECT COUNT(*) FROM seen_sources), (SELECT COUNT(*) FROM source_turns)) AS sourceCount`;
const evolution = `
  SELECT (SELECT COUNT(*) FROM reflex_items) AS reflexCount,
    COALESCE(SUM(shadow_triggers), 0) AS shadowTriggers,
    COALESCE(SUM(injected_turns), 0) AS injectedTurns,
    COALESCE(SUM(rescues), 0) AS rescues FROM model_mastery_stats`;

const review = `
  WITH checked AS (
    SELECT * FROM trials t JOIN responses r ON r.call=t.trigger WHERE r.status='completed'
  )
  SELECT (SELECT lastMode FROM recorder) AS lastRecordingMode,
    (SELECT COUNT(*) FROM observations) AS calls,
    (SELECT COUNT(DISTINCT topic) FROM observations WHERE basis='task') AS independentTasks,
    (SELECT COUNT(DISTINCT topic) FROM observations WHERE basis='delivery') AS deliveries,
    (SELECT COUNT(DISTINCT operation) FROM observations) AS operations,
    (SELECT COUNT(DISTINCT operation) FROM observations WHERE final='pending') AS pending,
    (SELECT COUNT(*) FROM procedures) AS versions,
    (SELECT COUNT(*) FROM responses WHERE status<>'completed') AS unfinished,
    COUNT(*) FILTER(WHERE arm='shadow') AS shadow,
    COUNT(*) FILTER(WHERE arm='control') AS control,
    COUNT(*) FILTER(WHERE arm IN ('reference','adopted')) AS offered,
    COUNT(*) FILTER(WHERE recalled) AS reads,
    COUNT(next) AS retries
  FROM checked`;

function report(kind, dir) {
  const file = kind === 'memory'
    ? join(memoryOptions(dir, false).dataDir, 'replica', 'selfmem-fts-index.sqlite')
    : kind === 'review' ? reviewDb(dir) : reflexDb(dir);
  if (!existsSync(file)) return { kind, initialized: false };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const counts = db.prepare({ memory, evolution, review }[kind]).get();
    // This command is read-only. Older projections remain readable without
    // initializing a new table or upgrading an inactive deployment.
    if (kind === 'review' && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inquiries'").get()) {
      const leads = db.prepare(`SELECT COUNT(*) AS detected, COUNT(prompted) AS promptsPrepared FROM inquiries`).get();
      return { kind, initialized: true, ...counts, ...leads };
    }
    return { kind, initialized: true, ...counts };
  } finally {
    db.close();
  }
}

try {
  const { values, positionals } = parseArgs({
    options: { 'data-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  const [kind] = positionals;
  if (values.help) console.log(usage);
  else if (positionals.length !== 1 || !['memory', 'evolution', 'review'].includes(kind) || !values['data-dir']?.trim()) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(report(kind, resolve(values['data-dir']))));
  }
} catch (error) {
  console.error('Could not read the deployment summary.', error.code ?? 'Invalid arguments');
  process.exitCode = 1;
}
