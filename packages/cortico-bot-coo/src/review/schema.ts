/** Local evidence only. Recreate the projection when adding new kinds of delayed receipt. */
import type { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE IF NOT EXISTS calls(
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT NOT NULL, tool TEXT NOT NULL, contract TEXT NOT NULL,
    target TEXT NOT NULL, topic TEXT NOT NULL, basis TEXT NOT NULL, source TEXT NOT NULL, reply TEXT NOT NULL,
    surface TEXT NOT NULL, result TEXT NOT NULL, operation TEXT, elapsed INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS model_calls ON calls(model, at);
  CREATE INDEX IF NOT EXISTS by_case ON calls(topic,model,tool,contract,target);
  CREATE INDEX IF NOT EXISTS window_size ON calls(model,tool,contract,at);
  CREATE INDEX IF NOT EXISTS by_operation ON calls(operation) WHERE operation IS NOT NULL;
  CREATE TABLE IF NOT EXISTS mobile(
    operation TEXT NOT NULL, kind TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(operation, kind)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receipts(cursor INTEGER PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS failure_groups(
    call TEXT PRIMARY KEY REFERENCES calls(id), kind TEXT NOT NULL
  ) STRICT;
  DROP VIEW IF EXISTS observations;
  CREATE VIEW observations AS
    SELECT c.*, c.rowid AS rowid_order, g.kind AS failure_group, CASE
        WHEN effect.result IS NOT NULL THEN effect.result
        WHEN c.result IN ('succeeded','observed','failed','needs_permission','unavailable','rejected')
          AND COALESCE(result.result, 'pending') IN ('pending','unknown') THEN c.result
        ELSE COALESCE(result.result, admission.result, c.result) END AS final
    FROM calls c
    LEFT JOIN failure_groups g ON g.call=c.id
    LEFT JOIN mobile effect ON effect.operation = c.operation AND effect.kind = 'effect'
    LEFT JOIN mobile admission ON admission.operation = c.operation AND admission.kind = 'admission'
    LEFT JOIN mobile result ON result.operation = c.operation AND result.kind = 'result';
  CREATE TABLE IF NOT EXISTS procedures(
    id TEXT PRIMARY KEY, model TEXT NOT NULL, tool TEXT NOT NULL, contract TEXT NOT NULL,
    ref TEXT NOT NULL, rev TEXT NOT NULL, created INTEGER NOT NULL,
    UNIQUE(model, tool, contract, ref, rev)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS changes(
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL REFERENCES procedures(id), stage TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS by_change ON changes(id,seq);
  CREATE TABLE IF NOT EXISTS boundaries(
    change INTEGER PRIMARY KEY REFERENCES changes(seq), calls INTEGER NOT NULL
  ) STRICT;
  DROP VIEW IF EXISTS history;
  CREATE VIEW history AS
    SELECT p.*, x.seq AS change, x.stage, x.at FROM changes x JOIN procedures p ON x.id = p.id;
  CREATE TABLE IF NOT EXISTS trials(
    id TEXT NOT NULL REFERENCES procedures(id), topic TEXT NOT NULL, arm TEXT NOT NULL, at INTEGER NOT NULL,
    trigger TEXT NOT NULL REFERENCES calls(id), next TEXT REFERENCES calls(id), recalled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(id, topic)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS trial_topic ON trials(topic) WHERE next IS NULL;
  CREATE INDEX IF NOT EXISTS same_case ON trials(topic,id);
  CREATE TABLE IF NOT EXISTS responses(
    call TEXT PRIMARY KEY REFERENCES calls(id), change INTEGER NOT NULL REFERENCES changes(seq),
    status TEXT NOT NULL, tokens INTEGER, combined INTEGER NOT NULL
  ) STRICT;
  DROP VIEW IF EXISTS open_trials;
  CREATE VIEW open_trials AS
    SELECT r.call FROM responses r
    JOIN history h ON h.change=r.change
    WHERE r.status IN ('started','completed') AND NOT EXISTS (
      SELECT 1 FROM history z WHERE z.model=h.model AND z.tool=h.tool AND z.contract=h.contract
        AND z.change>h.change
    );
  CREATE TABLE IF NOT EXISTS skipped(id TEXT PRIMARY KEY, model TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS skipped_by_model ON skipped(model, reason);
  CREATE TABLE IF NOT EXISTS recorder(id INTEGER PRIMARY KEY CHECK (id=1), lastMode TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS inquiries(
    model TEXT NOT NULL, tool TEXT NOT NULL, contract TEXT NOT NULL,
    prior TEXT NOT NULL REFERENCES calls(id), repeated TEXT NOT NULL REFERENCES calls(id),
    prompted TEXT REFERENCES calls(id), PRIMARY KEY(model,tool,contract)
  ) STRICT;
  DROP INDEX IF EXISTS repeated_failures;
  CREATE INDEX IF NOT EXISTS repeated_failures ON calls(model,tool,contract,basis,source,at)
    WHERE result='failed' OR operation IS NOT NULL;
  CREATE INDEX IF NOT EXISTS prompted_cases ON inquiries(prompted) WHERE prompted IS NOT NULL;
  PRAGMA user_version = 5;
`;

export function initialize(db: DatabaseSync) {
  // The Core owns durable events. Let the WAL group routine projection writes.
  // Explicit selections switch to FULL for their transaction (Journal.write).
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 500; PRAGMA synchronous = NORMAL');
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version > 5) throw new Error('Newer review database.');
  if (version === 5) return;
  db.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE');
  try {
    db.exec(schema);
    // Earlier projections computed cross-procedure overlap while reading. Preserve
    // those conservative exclusions once. No earlier evidence is promoted on upgrade.
    if (version < 3 && version > 0) db.exec(`
      UPDATE responses SET combined=1 WHERE call IN (
        SELECT t.trigger FROM trials t WHERE EXISTS (
          SELECT 1 FROM trials s WHERE s.topic=t.topic AND s.id<>t.id
        )
      )`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
