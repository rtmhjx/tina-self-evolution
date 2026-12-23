#!/usr/bin/env node
/** Read only counts in the selected deployment. No fallback to environment paths or run logs. */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { memoryOptions, reflexDb } from '../packages/cortico-bot-coo/src/tina-paths.ts';

const usage = 'node scripts/tina-state.mjs memory|evolution --data-dir <deployment-data-directory>';
const memory = `
  SELECT (SELECT COUNT(*) FROM indexed_entries) AS noteCount,
    MAX((SELECT COUNT(*) FROM seen_sources), (SELECT COUNT(*) FROM source_turns)) AS sourceCount`;
const evolution = `
  SELECT (SELECT COUNT(*) FROM reflex_items) AS reflexCount,
    COALESCE(SUM(shadow_triggers), 0) AS shadowTriggers,
    COALESCE(SUM(injected_turns), 0) AS injectedTurns,
    COALESCE(SUM(rescues), 0) AS rescues FROM model_mastery_stats`;

function report(kind, dir) {
  const file = kind === 'memory'
    ? join(memoryOptions(dir, false).dataDir, 'replica', 'selfmem-fts-index.sqlite')
    : reflexDb(dir);
  if (!existsSync(file)) return { kind, initialized: false };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const counts = db.prepare(kind === 'memory' ? memory : evolution).get();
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
  else if (positionals.length !== 1 || !['memory', 'evolution'].includes(kind) || !values['data-dir']?.trim()) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(report(kind, resolve(values['data-dir']))));
  }
} catch (error) {
  console.error('Could not read the deployment summary.', error.code ?? 'Invalid arguments');
  process.exitCode = 1;
}
