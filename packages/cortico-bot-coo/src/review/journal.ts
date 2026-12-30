/**
 * Core owns the event log. This index keeps enough information to join a delayed
 * phone result and compare the first retry in distinct tasks. A procedure points to
 * a Git revision in SelfMem. Its body never enters the index.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { initialize } from './schema.ts';
import { ReviewInputError } from './error.ts';
import { evaluate, type Comparison, type Arm } from './measurement.ts';
import { key, nativeReceipt, type Case, type Fact, type Result } from './facts.ts';

export interface Note { ref: string; rev: string }

export interface Binding {
  model: string;
  tool: string;
  contract: string;
}

export interface Sample extends Binding, Fact {
  id: string;
  task: Case;
  target: string;
  round: number;
  duration: number;
  failureGroup?: string;
}

type Stage = 'trial' | 'adopted' | 'retired';

interface Selection extends Binding, Note {
  id: string;
  stage: Stage;
  change: number;
}

export interface Offer extends Selection {
  arm: Arm;
  sample: Sample;
}

export class Journal {
  private readonly db: DatabaseSync;
  private readonly writeCall;
  private readonly writeOutcome;
  private readonly selection;
  private readonly followups;
  private readonly group;
  private readonly discover;
  private readonly invalidate;
  private readonly byOperation;
  private readonly invite;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    try {
      initialize(this.db);
      this.writeCall = this.db.prepare('INSERT OR IGNORE INTO calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
      this.writeOutcome = this.db.prepare(`
        INSERT INTO mobile VALUES(?, ?, ?) ON CONFLICT(operation, kind)
        DO UPDATE SET result = 'conflict' WHERE mobile.result <> excluded.result`);
      this.selection = this.db.prepare(`SELECT * FROM history WHERE model=? AND tool=? AND contract=?
        ORDER BY change DESC LIMIT 1`);
      // Each trial measures only the first later call with the same operation type.
      this.followups = this.db.prepare(`
        UPDATE trials SET next = ? WHERE next IS NULL AND topic = ? AND trigger IN (
          SELECT id FROM calls WHERE topic=? AND model=? AND tool=? AND contract=? AND target=?
            AND (operation IS NULL OR operation IS NOT ?)
        ) AND EXISTS (SELECT 1 FROM open_trials a WHERE a.call=trials.trigger)`);
      // Two different cases identify a question worth investigating. This
      // does not assert a common cause, a successful fix or a measured gain.
      this.group = this.db.prepare('INSERT INTO failure_groups VALUES (?,?)');
      this.byOperation = this.db.prepare('SELECT id FROM observations WHERE operation=? AND final=\'failed\'');
      this.invalidate = this.db.prepare(`
        DELETE FROM inquiries WHERE prompted IS NULL AND EXISTS (
          SELECT 1 FROM observations o WHERE o.operation=? AND o.final<>'failed'
          AND o.id IN (inquiries.prior,inquiries.repeated))`);
      this.discover = this.db.prepare(`
        INSERT OR IGNORE INTO inquiries(model,tool,contract,prior,repeated)
        SELECT b.model,b.tool,b.contract,
          CASE WHEN a.rowid_order<b.rowid_order THEN a.id ELSE b.id END,
          CASE WHEN a.rowid_order<b.rowid_order THEN b.id ELSE a.id END
        FROM observations b
        JOIN observations a ON a.model=b.model AND a.tool=b.tool AND a.contract=b.contract
          AND a.basis=b.basis AND a.source=b.source AND a.topic<>b.topic
          AND a.failure_group IS b.failure_group
          AND (a.operation IS NULL OR a.operation IS NOT b.operation)
        WHERE b.id=? AND b.final='failed' AND a.final='failed'
          AND (a.result='failed' OR a.operation IS NOT NULL)
          AND (b.basis='task' OR (b.basis='delivery' AND b.source IN ('console','phone','coolink','qq_bridge','room')))
          AND NOT EXISTS (SELECT 1 FROM history WHERE model=b.model AND tool=b.tool AND contract=b.contract)
          AND NOT EXISTS (SELECT 1 FROM inquiries WHERE model=b.model AND tool=b.tool AND contract=b.contract)
        ORDER BY a.at DESC LIMIT 1`);
      // A suggestion is transient. Do not mix it into a live comparison or
      // resurrect a procedure which the operator or the model retired.
      this.invite = this.db.prepare(`
        UPDATE inquiries AS q SET prompted=? WHERE q.model=? AND q.tool=? AND q.contract=?
          AND q.prompted IS NULL AND NOT EXISTS (
            SELECT 1 FROM history WHERE model=q.model AND tool=q.tool AND contract=q.contract)
          AND NOT EXISTS (SELECT 1 FROM trials WHERE topic=?)
          AND EXISTS (SELECT 1 FROM observations a, observations b, observations c
            WHERE a.id=q.prior AND b.id=q.repeated AND c.id=?
              AND a.final='failed' AND b.final='failed' AND c.final='failed'
              AND b.basis=c.basis AND b.source=c.source AND b.failure_group IS c.failure_group AND c.model=q.model
              AND c.tool=q.tool AND c.contract=q.contract AND c.topic=?)`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  recording(mode: string) {
    this.db.prepare('INSERT OR REPLACE INTO recorder VALUES(1,?)').run(mode);
  }

  close() { this.db.close(); }

  private write<T>(fn: () => T, durability: 'event' | 'decision' = 'event'): T {
    const durable = durability === 'decision';
    if (durable) this.db.exec('PRAGMA synchronous = FULL');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      if (durable) this.db.exec('PRAGMA synchronous = NORMAL');
    }
  }

  record(s: Sample) {
    this.write(() => {
      const { changes } = this.writeCall.run(s.id, Date.now(), s.model, s.tool, s.contract, s.target, s.task.id,
        s.task.basis, s.task.source, s.task.reply, s.surface, s.result, s.operation ?? null, Math.round(s.duration));
      if (!changes) return;
      this.followups.run(s.id, s.task.id, s.task.id, s.model, s.tool, s.contract, s.target, s.operation ?? null);
      if (s.failureGroup && s.result === 'failed') this.group.run(s.id, s.failureGroup);
      // A previously archived effect can already resolve this call.
      if (s.result === 'failed' || s.operation) this.discover.run(s.id);
    });
  }

  inviteOnce(sample: Sample): boolean {
    return Boolean(this.invite.run(sample.id, sample.model, sample.tool, sample.contract,
      sample.task.id, sample.id, sample.task.id).changes);
  }

  /** Events may arrive before the originating tool returns or after a restart. */
  native(event: EventEnvelope) {
    const fact = nativeReceipt(event);
    if (!fact) return;
    this.write(() => {
      if (this.writeOutcome.run(fact.operation, fact.kind, fact.result).changes) {
        // Retract stale, unsent questions. Preserve a prepared hint so it can
        // still disqualify a mixed trial even after the effect has changed.
        this.invalidate.run(fact.operation);
        for (const row of this.byOperation.all(fact.operation)) this.discover.run(row.id);
      }
      this.checkpoint(event.cursor);
    });
  }

  /** Track the inspected prefix, including stretches that contain only unrelated messages. */
  checkpoint(cursor: number) {
    this.db.prepare('DELETE FROM receipts WHERE cursor<?').run(cursor);
    this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?)').run(cursor);
  }

  get lastCursor(): number {
    return Number(this.db.prepare('SELECT MAX(cursor) AS latest FROM receipts').get()!.latest ?? 0);
  }

  get tracksOperations(): boolean {
    return !!this.db.prepare('SELECT 1 FROM calls WHERE operation IS NOT NULL LIMIT 1').get();
  }

  get pendingOperations(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM observations WHERE operation IS NOT NULL
      AND final IN ('pending','unknown') LIMIT 1`).get();
  }

  private current(scope: Binding) {
    return this.selection.get(scope.model, scope.tool, scope.contract) as unknown as Selection | undefined;
  }

  private count(scope: Binding) {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM calls WHERE model=? AND tool=? AND contract=?')
      .get(scope.model, scope.tool, scope.contract)!.n);
  }

  private select(scope: Binding, id: string, stage: Stage) {
    const result = this.db.prepare('INSERT INTO changes(id,stage,at) VALUES (?,?,?)').run(id, stage, Date.now());
    this.db.prepare('INSERT INTO boundaries VALUES(?,?)').run(result.lastInsertRowid, this.count(scope));
    return this.current(scope)!;
  }

  /** Registering an existing revision is idempotent. Its trials survive switching away and back. */
  register(scope: Binding, note: Note) {
    return this.write(() => {
      const identity = [scope.model, scope.tool, scope.contract, note.ref, note.rev] as const;
      const prior = this.db.prepare(`SELECT id FROM procedures
        WHERE model=? AND tool=? AND contract=? AND ref=? AND rev=?`).get(...identity);
      const id = prior ? String(prior.id) : randomUUID();
      if (!prior) this.db.prepare('INSERT INTO procedures VALUES(?,?,?,?,?,?,?)').run(id, ...identity, Date.now());
      const active = this.current(scope);
      if (active?.id === id && active.stage !== 'retired') return active;
      return this.select(scope, id, 'trial');
    }, 'decision');
  }

  /** A change is an explicit choice. It never writes a measured win into another field. */
  change(scope: Binding, expected: number, stage: Stage | 'undo') {
    return this.write(() => {
      const selected = this.current(scope);
      if (!selected || selected.change !== expected) throw new ReviewInputError('The selection changed. Inspect the current version.');
      if (stage !== 'undo') return this.select(scope, selected.id, stage);
      const previous = this.db.prepare(`SELECT id, stage FROM history
        WHERE model=? AND tool=? AND contract=? AND change<? ORDER BY change DESC LIMIT 1`)
        .get(scope.model, scope.tool, scope.contract, expected);
      return previous ? this.select(scope, String(previous.id), previous.stage as Stage)
        : this.select(scope, selected.id, 'retired');
    }, 'decision');
  }

  candidate(sample: Sample, shadow: boolean): Offer | undefined {
    if (sample.result !== 'failed' || sample.task.basis === 'unassigned' || sample.task.basis === 'mixed') return;
    const current = this.current(sample);
    if (!current || current.stage === 'retired') return;
    // Switching revisions in the middle of one case cannot create fresh evidence.
    const seen = this.db.prepare(`SELECT 1 FROM trials t JOIN procedures p ON t.id=p.id
      WHERE t.topic=? AND p.model=? AND p.tool=? AND p.contract=? LIMIT 1`)
      .get(sample.task.id, sample.model, sample.tool, sample.contract);
    if (seen) return;
    // Assignment depends only on stable IDs and survives retries or reordering.
    const arm = shadow ? 'shadow' : current.stage === 'adopted' ? 'adopted'
      : parseInt(key(current.id, sample.task.id)[0], 16) < 8 ? 'control' : 'reference';
    return { ...current, sample, arm };
  }

  /** Core can dispatch a complete streamed call before the response finishes. Reserve the case first. */
  sent(offer: Offer, status: 'started' | 'completed' = 'completed', combined = false) {
    const { id, sample, arm, change } = offer;
    return this.write(() => {
      if (this.current(sample)?.change !== change) return false;
      const { changes } = this.db.prepare(`INSERT OR IGNORE INTO trials(id,topic,arm,at,trigger) VALUES(?,?,?,?,?)`)
        .run(id, sample.task.id, arm, Date.now(), sample.id);
      if (!changes) return false;
      const prompted = this.db.prepare(`SELECT 1 FROM inquiries q JOIN calls c ON c.id=q.prompted
        WHERE c.topic=? LIMIT 1`).get(sample.task.id);
      this.db.prepare('INSERT INTO responses VALUES(?,?,?,NULL,?)').run(sample.id, change, status, Number(combined || Boolean(prompted)));
      // Freeze interference at exposure. A later trial of the same task must not
      // change a closed window, even when both starts share a clock timestamp.
      this.db.prepare(`WITH active AS MATERIALIZED (
          SELECT t.trigger FROM trials t JOIN open_trials a ON a.call=t.trigger WHERE t.topic=?
        ) UPDATE responses SET combined=1 WHERE call IN active AND (SELECT COUNT(*) FROM active)>1`)
        .run(sample.task.id);
      return true;
    });
  }

  finish(offer: Offer, completed: boolean, tokens: number | null) {
    this.db.prepare(`UPDATE responses SET status=?, tokens=? WHERE call=? AND status='started'`)
      .run(completed ? 'completed' : 'interrupted', tokens, offer.sample.id);
  }

  recall(model: string, topic: string, note: Note) {
    this.db.prepare(`UPDATE trials SET recalled=1 WHERE topic=? AND next IS NULL
      AND EXISTS (SELECT 1 FROM open_trials a WHERE a.call=trials.trigger)
      AND id IN (SELECT id FROM procedures WHERE model=? AND ref=? AND rev=?)`)
      .run(topic, model, note.ref, note.rev);
  }

  skipped(call: string, model: string, reason: string) {
    this.db.prepare('INSERT OR IGNORE INTO skipped VALUES(?,?,?)').run(call, model, reason);
  }

  summary(model: string, tool?: string, offset = 0) {
    const totals = this.db.prepare(`SELECT COUNT(*) AS calls, COUNT(DISTINCT operation) AS operations,
        COUNT(DISTINCT CASE WHEN basis='task' THEN topic END) AS tasks,
        COUNT(DISTINCT CASE WHEN basis='delivery' THEN topic END) AS deliveries
      FROM calls WHERE model=?`).get(model);
    const skipped = this.db.prepare('SELECT reason, COUNT(*) AS count FROM skipped WHERE model=? GROUP BY reason').all(model);
    const size = 6;
    const recent = this.db.prepare(`SELECT tool, contract, surface, basis, source, reply, result AS initial, final,
        COUNT(*) AS calls, COUNT(DISTINCT topic) AS cases, SUM(elapsed) AS elapsedMs
      FROM observations WHERE model=? AND (? IS NULL OR tool=?)
      GROUP BY tool, contract, surface, basis, source, reply, result, final
      ORDER BY MAX(rowid_order) DESC LIMIT ? OFFSET ?`)
      .all(model, tool ?? null, tool ?? null, size + 1, offset);
    const selections = this.db.prepare(`SELECT h.tool,h.change,h.stage,h.id,h.ref,h.rev,h.contract FROM history h
      WHERE model=? AND (? IS NULL OR tool=?) AND change=(
        SELECT MAX(change) FROM history WHERE model=h.model AND tool=h.tool AND contract=h.contract)
      ORDER BY change DESC LIMIT ? OFFSET ?`).all(model, tool ?? null, tool ?? null, size + 1, offset);
    // Project only tool, timing and attribution. Case IDs, text and raw paths
    // stay out of the model response. Late effect receipts can invalidate a lead.
    const inquiries = this.db.prepare(`SELECT q.tool,q.contract,b.basis,b.source,a.at AS priorAt,b.at AS repeatedAt,
        q.prompted IS NOT NULL AS promptPrepared
      FROM inquiries q JOIN observations a ON a.id=q.prior JOIN observations b ON b.id=q.repeated
      WHERE q.model=? AND (? IS NULL OR q.tool=?) AND a.final='failed' AND b.final='failed'
        AND NOT EXISTS (SELECT 1 FROM history h WHERE h.model=q.model AND h.tool=q.tool AND h.contract=q.contract)
      ORDER BY b.rowid_order DESC LIMIT ? OFFSET ?`)
      .all(model, tool ?? null, tool ?? null, size + 1, offset);
    const next = Math.max(selections.length, recent.length, inquiries.length) > size ? offset + size : undefined;
    return { model, totals, skipped, recent: recent.slice(0, size), selections: selections.slice(0, size),
      inquiries: inquiries.slice(0, size), next };
  }

  /** Keep missing retries in the denominator. A tool return and an observed device effect are distinct. */
  measure(model: string, id: string, offset = 0) {
    const record = this.db.prepare('SELECT tool, ref, rev, created, contract FROM procedures WHERE model=? AND id=?').get(model, id);
    if (!record) throw new ReviewInputError('Unknown procedure for this model.');
    const size = 4;
    const epochs = this.db.prepare('SELECT seq FROM changes WHERE id=? ORDER BY seq DESC LIMIT ? OFFSET ?')
      .all(id, size + 1, offset);
    const first = epochs.at(Math.min(size, epochs.length) - 1)?.seq ?? -1;
    const last = epochs[0]?.seq ?? -1;
    const next = epochs.length > size ? offset + size : undefined;
    // Aggregate by comparable evidence in SQLite. A long-running trial does not grow the JS heap.
    // Use receipt order, including prep work and note reads. The by_case index
    // limits each count to this model and topic. Later verification is separate.
    // A LEFT JOIN on the multi-table observations view can materialize every
    // historical call. Resolve the final device result only for a matched retry.
    const rows = this.db.prepare(`SELECT t.arm, f.basis, COUNT(*) AS cases,
        (SELECT final FROM observations WHERE id=t.next) AS final,
        SUM(CASE WHEN t.next IS NOT NULL THEN (
          SELECT COUNT(*) FROM calls p WHERE p.topic=f.topic AND p.model=f.model
            AND p.rowid>f.rowid AND p.rowid<=n.rowid
        ) END) AS through_retry,
        SUM(t.recalled) AS recalled, SUM(n.elapsed) AS elapsed, r.status, SUM(r.tokens) AS tokens,
        COUNT(r.tokens) AS metered, r.change, r.combined AS mixed
      FROM trials t JOIN calls f ON t.trigger=f.id
      JOIN responses r ON r.call=f.id LEFT JOIN calls n ON n.id=t.next
      WHERE t.id=? AND r.change BETWEEN ? AND ?
      GROUP BY r.change, t.arm, f.basis, final, r.status, mixed
      ORDER BY r.change DESC, t.arm, f.basis`).all(id, first, last);
    const counts = new Map<string, Comparison>();
    let unfinished = 0;
    for (const row of rows) {
      if (row.status !== 'completed') {
        unfinished += Number(row.cases);
        continue;
      }
      const arm = String(row.arm) as Arm;
      const basis = String(row.basis) as Case['basis'];
      const mixed = !!row.mixed;
      const group = [arm, basis, mixed, row.change].join('/');
      const item: Comparison = counts.get(group) ?? {
        arm, basis, mixed, change: Number(row.change), cases: 0, recalled: 0, noRetry: 0,
        callsToRetry: null, elapsedMs: 0, measuredResponses: 0, responseTokens: null, results: {},
      };
      item.cases += Number(row.cases);
      item.recalled += Number(row.recalled);
      item.elapsedMs += Number(row.elapsed);
      if (row.through_retry !== null) {
        item.callsToRetry = (item.callsToRetry ?? 0) + Number(row.through_retry);
      }
      if (row.tokens !== null) {
        item.measuredResponses += Number(row.metered);
        item.responseTokens = (item.responseTokens ?? 0) + Number(row.tokens);
      }
      if (row.final === null) item.noRetry += Number(row.cases);
      else {
        const status = row.final as Result;
        item.results[status] = (item.results[status] ?? 0) + Number(row.cases);
      }
      counts.set(group, item);
    }
    const comparison = [...counts.values()];
    // A later adoption or undo cannot lengthen an earlier experiment.
    const windows = this.db.prepare(`SELECT x.change, x.at AS started, s.calls AS startCount,
        e.calls AS endCount, y.at AS stopped
      FROM history x JOIN boundaries s ON s.change=x.change
      LEFT JOIN changes y ON y.seq=(SELECT MIN(z.change) FROM history z WHERE z.model=x.model
        AND z.tool=x.tool AND z.contract=x.contract AND z.change>x.change)
      LEFT JOIN boundaries e ON e.change=y.seq
      WHERE x.id=? AND x.change BETWEEN ? AND ? AND x.stage='trial' ORDER BY x.change DESC`).all(id, first, last);
    const reviews = windows.map(win => {
      const end = Number(win.stopped ?? Date.now());
      const calls = Number(win.endCount ?? this.count({ model, tool: String(record.tool), contract: String(record.contract) }))
        - Number(win.startCount);
      const change = Number(win.change);
      const subset = comparison.filter(item => item.change === change);
      return { change, closed: win.stopped !== null, ...evaluate(subset, calls, end - Number(win.started)) };
    });
    return { id, ...record, unfinished, comparison, reviews, next };
  }
}
