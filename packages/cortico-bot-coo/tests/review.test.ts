import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nullLogger } from 'cortico/core/util.ts';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { evaluate, type Comparison } from '../src/review/measurement.ts';
import { delivery, failureGroup, key, modelKey, receipt, target, type Case } from '../src/review/facts.ts';
import { Journal, type Binding, type Sample } from '../src/review/journal.ts';
import { deploymentMemory } from '../src/tina-memory.ts';
import { reviewRuntime } from '../src/review/runtime.ts';

const scope: Binding = { model: modelKey('one', { model: 'sample' }), tool: 'edit_file', contract: 'a' };
const note = { ref: 'note:demo', rev: 'a447493d3851' };
const mobile = { world_id: 'milkcoo-app', device_id: 'device-sentinel', operation_id: 'op-sentinel', path: '/native/tts' };
const task = (id: string): Case => ({ id, basis: 'task', source: 'peer', reply: 'peer' });
const example = (id: string, options: Partial<Sample> = {}): Sample => ({
  ...scope, id, task: task('one'), target: key('x'), surface: 'tool', result: 'failed', duration: 1.5, round: 1, ...options,
});
function event(cursor: number, fields: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    type: 'coo_mobile.message', source: 'milkcoo-app', cursor, ts: new Date().toISOString(),
    origin: 'external', text: 'external-sentinel', ...fields,
  };
}
function effect(cursor: number, overrides: Record<string, unknown> = {}): EventEnvelope {
  return event(cursor, {
    type: 'coo_mobile.native_receipt', contextDelivery: 'archive-only',
    meta: { ...mobile, source_kind: 'native_receipt', reply_channel: 'none',
      receipt_kind: 'effect', phase: 'completed', outcome: 'succeeded', ...overrides },
  });
}

describe('Host attribution', () => {
  it('attributes CooLink separately and observes only the matching chat line', () => {
    const source = 'coolink-app';
    const incoming = event(1, { source, type: 'coolink-app.message',
      meta: { source_kind: 'phone', reply_channel: source } });
    const reply = event(2, { source, type: 'coolink-app.self', contextDelivery: 'archive-only',
      meta: { source_kind: 'phone_receipt', reply_channel: 'none' } });
    expect(delivery([incoming, reply])).toMatchObject({ source: 'coolink', reply: source, basis: 'delivery' });
    expect(delivery([reply])).toBeUndefined();
    expect(delivery([{ ...incoming, source: 'milkcoo-app' }])?.source).toBe('unverified');
    const shown = { world_id: source, operation_id: 'call', action: 'phone_say',
      phase: 'completed', outcome: 'succeeded', evidence: 'chat_dom' };
    const read = (overrides = {}, failed = false) =>
      receipt('phone_say', JSON.stringify({ ...shown, ...overrides }), failed, {}, 'call');
    expect(read()).toEqual({ surface: 'mobile', result: 'observed' });
    expect(read({ phase: 'accepted', outcome: 'pending', evidence: 'world_only' }).result).toBe('pending');
    for (const change of [{ world_id: 'milkcoo-app' }, { operation_id: 'different' },
      { action: 'phone_ask' }, { phase: 'accepted' }, { evidence: 'world_only' }]) {
      expect(read(change).result).toBe('unknown');
    }
    expect(read({}, true).result).toBe('failed');
  });

  it('keeps a task across reassignments and separates mixed deliveries, background reports and private chats', () => {
    const assignment = (n: number) => event(n, { source: 'peer-stream', type: 'peer.dispatch', origin: 'internal',
      meta: { taskId: 'topic', epoch: n, assignmentRev: n } });
    expect(delivery([assignment(1)])).toEqual(delivery([assignment(2)]));
    expect(delivery([assignment(1), assignment(2)])).toEqual(delivery([assignment(2)]));
    const report = event(2, { source: 'swarm-inbox', type: 'peer.report', senderKey: 'verified',
      meta: { taskId: 'topic', epoch: 1, assignmentRev: 1, hop: 1, reportSeq: 1, reportId: 'verified' } });
    expect(delivery([report])).toEqual({ ...delivery([assignment(1)]), source: 'peer_review', reply: 'none' });
    expect(delivery([{ ...report, senderKey: 'stale' }])?.basis).toBe('delivery');
    expect(delivery([report, assignment(1)])?.basis).toBe('mixed');
    const phone = event(3, { meta: { source_kind: 'phone', reply_channel: 'mobile' } });
    const reply = event(4, { meta: { source_kind: 'peer_worker', reply_channel: 'none' } });
    expect(delivery([phone])).toMatchObject({ basis: 'delivery', source: 'phone', reply: 'mobile' });
    expect(delivery([phone, reply])).toMatchObject({ basis: 'mixed', reply: 'none' });
    expect(delivery([reply])).toMatchObject({ source: 'peer_worker', reply: 'none' });
    expect(delivery([effect(5)])).toBeUndefined();
    expect(delivery([event(6, { source: 'example', meta: phone.meta, text: '[phone]' })]))
      .toMatchObject({ source: 'unverified', reply: 'none' });
  });

  it('uses receipt fields rather than quoted prose or the transport flag', () => {
    const json = JSON.stringify;
    expect(receipt('cua_act', json({ ok: true, dryRun: true, doneReason: 'done' }), false).result).toBe('planned');
    expect(receipt('pet_cua_click', json({ phase: 'accepted', outcome: 'pending' }) + '\nextra', false))
      .toEqual({ surface: 'pet', result: 'pending' });
    expect(receipt('cua_act', json({ phase: 'unknown', ok: false }), true).result).toBe('unknown');
    expect(receipt('cua_act', json({ outcome: 'succeeded', phase: 'completed' }), false).result).toBe('unknown');
    expect(receipt('cua_locate_text', json({ kind: 'observation', outcome: 'succeeded', phase: 'completed' }), false).result).toBe('observed');
    expect(receipt('coodock_use', json({ phase: 'blocked', outcome: 'needs_permission', ok: false }), true).result).toBe('needs_permission');
    expect(receipt('coodock_use', json({ ...mobile, state: 'queued' }), false, { action: 'device_result' }))
      .toEqual({ surface: 'mobile', result: 'observed' });
    expect(receipt('workspace_read', json({ phase: 'completed', outcome: 'succeeded' }), false).result).toBe('returned');
    expect(receipt('workspace_run', 'RUN exit=1\n{"outcome":"succeeded"}', false).result).toBe('failed');
    expect(receipt('coodock_use', 'note\n{"outcome":"succeeded"}', false).result).toBe('unknown');
  });

  it('uses the same target for the two phone transports and distinguishes commands, desktop windows and searches', () => {
    const invocation = (input: object) => target('coodock_use', { action: 'device_request', argsJson: JSON.stringify(input) });
    const a = { device_id: 'a', path: '/native/audio', args: { action: 'tts' } };
    expect(invocation(a)).toEqual(target('coodock_use', { action: 'device_request', ...a }));
    expect(invocation(a)).not.toEqual(invocation({ ...a, device_id: 'b' }));
    expect(invocation(a)).not.toEqual(invocation({ ...a, args: { action: 'vibrate' } }));
    expect(invocation(a)).not.toEqual(invocation({ ...a, path: '/native/capture' }));
    const spoken = { ...a, operation_id: 'one', wait_ms: 500, args: { action: 'tts', text: 'first' } };
    expect(invocation(spoken)).toBe(invocation({ ...spoken, wait_ms: 1, operation_id: 'two' }));
    expect(invocation(spoken)).not.toBe(invocation({ ...spoken, args: { ...spoken.args, text: 'second' } }));
    expect(target('coodock_use', { action: 'device_result', operation_id: 'one' }))
      .not.toBe(target('coodock_use', { action: 'device_result', operation_id: 'two' }));
    const command = target('workspace_run', { cwd: 'here', script: 'exit 7' });
    expect(command).toBe(target('workspace_run', { script: 'exit 7', cwd: 'here' }));
    expect(command).not.toBe(target('workspace_run', { cwd: 'here', script: 'exit 0' }));
    expect(target('cua_act', { goal: 'view', windowTitle: 'notes' })).not.toBe(target('cua_act', { goal: 'view', windowTitle: 'mail' }));
    expect(target('cua_locate_text', { query: 'today' })).not.toBe(target('cua_locate_text', { query: 'tomorrow' }));
  });

  it('accepts an internal console message, preserves planned status, and ignores JSON quoted inside a proxy result', () => {
    const input = event(1, { type: 'console.message', source: 'console', origin: 'internal' });
    expect(delivery([input])).toMatchObject({ source: 'console', basis: 'delivery' });
    expect(delivery([{ ...input, contextDelivery: 'archive-only' }])).toBeUndefined();
    expect(delivery([input, event(2)])?.basis).toBe('mixed');
    const plan = { ok: false, phase: 'planned', outcome: 'pending' };
    expect(receipt('cua_act', JSON.stringify(plan), true).result).toBe('planned');
    expect(receipt('cua_future', JSON.stringify(plan), false).surface).toBe('tool');
    const outer = { worldId: 'desktop', tool: 'cua_act', ...plan, output: { phase: 'completed', outcome: 'succeeded' } };
    expect(receipt('world_hot_change', JSON.stringify(outer), true, { action: 'exec', id: 'desktop', tool: 'cua_act' }))
      .toEqual({ surface: 'desktop', result: 'planned' });
    expect(receipt('read_file', '[tool failed] try again', false, { path: 'sample.md' }).result).toBe('returned');
    expect(receipt('read_file', '[not found] a', false, { path: 'a' }).result).toBe('failed');
    expect(receipt('workspace_run', 'RUN steps 1/2 ok, 1 failed (1s)', false).result).toBe('failed');
  });

  it('counts neither a delivery nor a mixed intervention as an independent trial', () => {
    const arm = (arm: Comparison['arm'], returns: number): Comparison => ({
      arm, basis: 'task', mixed: false, change: 1, cases: 10, recalled: 0, noRetry: 10 - returns, results: { returned: returns },
      callsToRetry: returns || null, elapsedMs: 1, measuredResponses: 0, responseTokens: null,
    });
    const rows = [arm('reference', 7), arm('control', 4)];
    expect(evaluate(rows, 999, 86_399_999).decision).toBe('waiting');
    expect(evaluate(rows, 1, 86_400_000).decision).toBe('review_reference');
    expect(evaluate(rows, 1000, 0).reference.rate).toBe(0.7);
    expect(evaluate(rows, 0, 90_000_000).ready).toBe(false);
    expect(evaluate([rows[1], { ...rows[0], mixed: true }], 1000, 0).decision).toBe('insufficient_independent_tasks');
    expect(evaluate(rows.map(r => ({ ...r, basis: 'delivery' })), 1000, 0).decision).toBe('insufficient_independent_tasks');
    expect(evaluate([arm('reference', 1), rows[1]], 1000, 0).decision).toBe('no_observed_gain');
  });

  it('keeps the same alias on different endpoints and reasoning settings in different scopes', () => {
    const request = { model: 'sample', thinking: true, reasoningEffort: 'high' };
    const first = modelKey('one', request);
    expect(modelKey('one', { ...request })).toBe(first);
    expect(modelKey('two', request)).not.toBe(first);
    expect(modelKey('one', { ...request, reasoningEffort: 'low' })).not.toBe(first);
  });
});

describe('Deployment review journal', () => {
  let root: string, file: string, journal: Journal;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coo-review-'));
    file = join(root, 'events.sqlite');
    journal = new Journal(file);
  });
  afterEach(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('upgrades a v3 journal in place and can use a prior failure without rewriting its history', () => {
    journal.record(example('before'));
    journal.close();
    const database = new DatabaseSync(file);
    try { database.exec('DROP TABLE inquiries; PRAGMA user_version = 3;'); }
    finally { database.close(); }
    journal = new Journal(file);
    journal.record(example('after', { task: task('another') }));
    expect(journal.summary(scope.model)).toMatchObject({
      totals: { calls: 2, tasks: 2 }, inquiries: [{ basis: 'task', source: 'peer', promptPrepared: 0 }],
    });
  });

  it('detects separate cases and offers a question once without counting it as a trial', () => {
    const record = (id: string, options?: Partial<Sample>) => journal.record(example(id, options));
    const list = () => journal.summary(scope.model).inquiries;
    record('first');
    record('same');
    record('model', { model: 'other', task: task('two') });
    record('contract', { contract: 'b', task: task('two') });
    record('not-an-error', { result: 'rejected', task: task('two') });
    record('unassigned', { task: { ...task('two'), basis: 'unassigned' } });
    expect(list()).toHaveLength(0);
    const lead = example('next', { task: task('two') });
    journal.record(lead);
    expect(list()).toMatchObject([{ tool: scope.tool, basis: 'task', source: 'peer', promptPrepared: 0 }]);
    expect(journal.inviteOnce(lead)).toBe(true);
    journal.close();
    journal = new Journal(file);
    expect(journal.inviteOnce(lead)).toBe(false);
    expect(list()[0].promptPrepared).toBe(1);
    const selected = journal.register(scope, note);
    expect(list()).toHaveLength(0);
    const trial = journal.candidate(lead, false)!;
    journal.sent(trial);
    expect(journal.measure(scope.model, selected.id).comparison).toMatchObject([{ mixed: true }]);
    journal.change(scope, selected.change, 'retired');
    record('another', { task: task('three') });
    expect(list()).toHaveLength(0);
  });

  it('separates different peer failures and never keeps the error text or code', () => {
    const record = (id: string, error: string) => {
      const packet = JSON.stringify({ ok: false, error, message: 'private-path-' + id });
      const sample = example(id, { task: task(id), tool: 'peer_report', failureGroup: failureGroup(packet) });
      journal.record(sample);
      return sample;
    };
    record('task-1', 'STALE_ASSIGNMENT_REV');
    record('task-2', 'ARTIFACT_VERIFICATION_FAILED');
    expect(journal.summary(scope.model).inquiries).toHaveLength(0);
    const proof = record('task-3', 'ARTIFACT_VERIFICATION_FAILED');
    expect(journal.summary(scope.model).inquiries).toHaveLength(1);
    expect(journal.inviteOnce(record('task-4', 'STALE_ASSIGNMENT_REV'))).toBe(false);
    expect(journal.inviteOnce(proof)).toBe(true);
    expect(failureGroup('failed\n{"error":"ARTIFACT_VERIFICATION_FAILED","ok":false}')).toBeUndefined();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const groups = db.prepare('SELECT kind FROM failure_groups').all();
      expect(new Set(groups.map(row => row.kind)).size).toBe(2);
      expect(JSON.stringify(groups)).not.toMatch(/private-path|STALE|ARTIFACT/);
    } finally { db.close(); }
  });

  it('ignores duplicate device polls and retracts evidence invalidated by a late effect', () => {
    const first = example('first', { ...receipt('coodock_use', JSON.stringify({ ...mobile, phase: 'failed', outcome: 'failed' }), true) });
    journal.record(first);
    journal.record({ ...first, id: 'poll', task: task('second') });
    expect(journal.summary(scope.model).inquiries).toHaveLength(0);
    const distinct = { ...first, id: 'new', operation: 'another', task: task('third') };
    journal.record(distinct);
    expect(journal.summary(scope.model).inquiries).toHaveLength(1);
    journal.native(effect(5));
    expect(journal.summary(scope.model).inquiries).toHaveLength(0);
    expect(journal.inviteOnce(distinct)).toBe(false);
    const next = { ...first, id: 'later', operation: 'clean', task: task('fourth') };
    journal.record(next);
    expect(journal.inviteOnce(next)).toBe(true);
  });

  it('detects failures even when one arrives late and the other precedes its call', () => {
    const queued = (id: string) => example(id, { task: task(id), ...receipt('coodock_use', JSON.stringify({
      ...mobile, operation_id: id, phase: 'accepted', outcome: 'pending',
    })) });
    const failed = (id: string) => ({ operation_id: id, phase: 'failed', outcome: 'failed' });
    journal.record(queued('early-1'));
    journal.native(effect(1, failed('early-2')));
    journal.record(queued('early-2'));
    expect(journal.summary(scope.model).inquiries).toHaveLength(0);
    journal.native(effect(2, failed('early-1')));
    expect(journal.summary(scope.model).inquiries).toHaveLength(1);
    journal.native(effect(3, { operation_id: 'early-2' }));
    expect(journal.summary(scope.model).inquiries).toHaveLength(0);
  });

  it('joins late or early effects only to matching operations, keeps contradictory final results visible', () => {
    const trigger = example('phone', { ...receipt('coodock_use', JSON.stringify({ ...mobile, phase: 'accepted', outcome: 'pending' }), false) });
    const status = () => journal.summary(scope.model).recent;
    journal.record(trigger);
    journal.record(trigger);
    journal.native(effect(1, { device_id: 'another' }));
    journal.native(effect(2, { path: '/native/audio' }));
    journal.native(effect(3, { world_id: 'another' }));
    journal.native({ ...effect(4), source: 'elsewhere' });
    expect(status()).toMatchObject([{ initial: 'pending', final: 'pending', calls: 1 }]);
    journal.close();
    journal = new Journal(file);
    expect(journal.pendingOperations).toBe(true);
    journal.native(effect(5));
    journal.native(effect(5));
    journal.native(effect(6, { receipt_kind: 'result', phase: 'accepted', outcome: 'pending' }));
    expect(status()).toMatchObject([{ initial: 'pending', final: 'succeeded', calls: 1 }]);
    journal.native(effect(7, { phase: 'failed', outcome: 'failed' }));
    expect(status()[0].final).toBe('conflict');
    journal.native(effect(8, { operation_id: 'early', phase: 'failed', outcome: 'failed' }));
    const early = JSON.stringify({ ...mobile, operation_id: 'early', phase: 'running', outcome: 'pending' });
    journal.record(example('early', { ...receipt('coodock_use', early, false) }));
    expect(status()).toContainEqual(expect.objectContaining({ final: 'failed' }));
    expect(journal.lastCursor).toBe(8);
    journal.close();
    expect(readFileSync(file).toString()).not.toMatch(/device-sentinel|op-sentinel|external-sentinel/);
    journal = new Journal(file);
  });

  it('counts the calls through a matching retry including a note read, with no charge to adjacent cases', () => {
    const { id } = journal.register(scope, note);
    const trigger = example('trigger');
    journal.record(trigger);
    journal.sent(journal.candidate(trigger, false)!);
    const measure = () => journal.measure(scope.model, id).comparison[0];
    expect(measure()).toMatchObject({ cases: 1, noRetry: 1, callsToRetry: null });

    journal.record(example('read', { tool: 'mem_read', contract: 'notes', result: 'returned' }));
    journal.recall(scope.model, trigger.task.id, note);
    journal.record(example('other-case', { task: task('other'), result: 'returned' }));
    journal.record(example('other-model', { model: 'other', result: 'returned' }));
    journal.record(example('prepare', { target: key('prepare'), result: 'returned' }));
    journal.record(example('match', { result: 'returned' }));
    journal.record(example('verify', { result: 'returned' }));
    expect(measure()).toMatchObject({ cases: 1, noRetry: 0, recalled: 1, callsToRetry: 3 });
    journal.close();
    journal = new Journal(file);
    expect(measure().callsToRetry).toBe(3);
  });

  it('counts the first comparable retry once and keeps missed retries, independent tasks and control samples', () => {
    const { id } = journal.register(scope, note);
    const totals = { control: 0, reference: 0 };
    for (let i = 0; i < 100; i++) {
      const sample = example('try' + i, { task: task('task-' + i) });
      journal.record(sample);
      const candidate = journal.candidate(sample, false)!;
      const arm = candidate.arm as keyof typeof totals;
      totals[arm]++;
      journal.sent(candidate);
      journal.sent(candidate);
      journal.record({ ...sample, id: 'unrelated' + i, target: 'another', result: 'returned' });
      journal.record({ ...sample, id: 'other' + i, model: 'another', result: 'returned' });
      if (i >= 10) {
        journal.record({ ...sample, id: 'again' + i, result: arm === 'reference' ? 'returned' : 'failed' });
        journal.record({ ...sample, id: 'later' + i, result: 'returned' });
      }
      expect(journal.candidate(sample, false)).toBeUndefined();
    }
    const { comparison } = journal.measure(scope.model, id);
    expect(comparison).toHaveLength(2);
    for (const row of comparison) {
      expect(row.cases).toBe(totals[row.arm as keyof typeof totals]);
      if (row.arm === 'control') expect(row.results.returned).toBeUndefined();
      expect(row.recalled).toBe(0);
      expect(row.callsToRetry).toBe((row.cases - row.noRetry) * 2);
    }
    expect(comparison.reduce((n, a) => n + a.noRetry, 0)).toBe(10);
    expect(() => journal.measure('other', id)).toThrow();
  });

  it('separates trial, shadow and selected versions, checks tool contracts and rolls back a replacement', () => {
    const a = journal.register(scope, note);
    const trigger = example('edit');
    journal.record(trigger);
    expect(journal.candidate(trigger, true)?.arm).toBe('shadow');
    expect(journal.candidate({ ...trigger, contract: 'v2' }, false)).toBeUndefined();
    expect(journal.candidate({ ...trigger, task: { ...trigger.task, basis: 'mixed' } }, false)).toBeUndefined();
    expect(journal.candidate({ ...trigger, result: 'needs_permission' }, false)).toBeUndefined();
    const active = journal.change(scope, a.change, 'adopted');
    const b = journal.register(scope, { ...note, rev: '7abcf6839aad' });
    expect(journal.candidate(trigger, false)).toMatchObject({ stage: 'trial', id: b.id, rev: '7abcf6839aad' });
    expect(() => journal.change(scope, active.change, 'retired')).toThrow();
    const undo = journal.change(scope, b.change, 'undo');
    expect(undo).toMatchObject({ stage: 'adopted', id: a.id, rev: note.rev });
    expect(journal.candidate(trigger, false)?.arm).toBe('adopted');
    journal.change(scope, undo.change, 'retired');
    expect(journal.candidate(trigger, false)).toBeUndefined();
    expect(journal.measure(scope.model, active.id).comparison).toEqual([]);
  });

  it('replays a phone receipt missed while the Bot was down, then detaches observation on close', async () => {
    const data = JSON.stringify({ ...mobile, phase: 'queued', outcome: 'pending' });
    journal.record(example('phone', { ...receipt('coodock_use', data, false) }));
    const mem = deploymentMemory(root, undefined, false);
    const runtime = reviewRuntime(file, 'shadow', mem);
    const events = new JsonlEventStore({ dataDir: root, run: 'test' });
    events.append(effect(1));
    runtime.attach(events);
    expect(journal.summary(scope.model).recent[0].final).toBe('succeeded');
    runtime.close();
    events.append(effect(2, { phase: 'failed', outcome: 'failed' }));
    expect(journal.summary(scope.model).recent[0].final).toBe('succeeded');
    await mem.close();
  });

  it('freezes overlap when a second procedure starts, even across restarts with the same task id', () => {
    const first = journal.register(scope, note);
    const next = { ...scope, model: 'another model', tool: 'read_file' };
    // Both selections already exist. Only the actual prompts can interfere.
    const second = journal.register(next, note);
    const expose = (id: string, binding: Binding, topic: string) => {
      const call = example(id, { ...binding, task: task(topic) });
      journal.record(call);
      expect(journal.sent(journal.candidate(call, false)!)).toBe(true);
    };
    expose('a', scope, 'used-again');
    expose('b', scope, 'overlap');
    expose('c', next, 'overlap');
    const mixedCases = (model: string, id: string) =>
      journal.measure(model, id).comparison.filter(row => row.mixed).reduce((sum, row) => sum + row.cases, 0);
    expect(mixedCases(next.model, second.id)).toBe(1);
    expect(mixedCases(scope.model, first.id)).toBe(1);
    journal.change(scope, first.change, 'retired');
    const frozen = journal.measure(scope.model, first.id);
    journal.close();
    journal = new Journal(file);
    expose('d', next, 'used-again');
    expect(journal.measure(scope.model, first.id)).toEqual(frozen);
    expect(mixedCases(next.model, second.id)).toBe(1);
  });

  it('keeps the denominator stable across streaming, interruption, a version switch and a late recall', () => {
    const selected = journal.register(scope, note);
    for (let i = 0; i < 3; i++) {
      const first = example('initial-' + i, { task: task(String(i)) });
      journal.record(first);
      const offer = journal.candidate(first, false)!;
      expect(journal.sent(offer, 'started')).toBe(true);
      if (i === 0) journal.record({ ...first, id: 'eager', result: 'returned' });
      journal.finish(offer, i !== 1, i === 0 ? 83 : null);
    }
    journal.change(scope, selected.change, 'retired');
    const measured = journal.measure(scope.model, selected.id);
    expect(measured.unfinished).toBe(1);
    expect(measured.reviews[0]).toMatchObject({ calls: 4, closed: true });
    expect(measured.comparison.reduce((n, row) => n + row.cases, 0)).toBe(2);
    expect(measured.comparison.reduce((n, row) => n + row.noRetry, 0)).toBe(1);
    expect(measured.comparison.reduce((n, row) => n + row.measuredResponses, 0)).toBe(1);
    expect(measured.comparison.reduce((n, row) => n + (row.responseTokens ?? 0), 0)).toBe(83);
    journal.recall(scope.model, '2', note);
    journal.record(example('late', { task: task('2'), result: 'returned' }));
    expect(journal.measure(scope.model, selected.id)).toEqual(measured);
  });

  it('links expiry and a background job return to their own operations, excluding idempotent device reads', () => {
    const queued = receipt('coodock_use', JSON.stringify({ ...mobile, state: 'queued' }), false);
    journal.record(example('phone', queued));
    journal.native(effect(1, { receipt_kind: 'admission', phase: 'blocked', outcome: 'unavailable' }));
    expect(journal.pendingOperations).toBe(false);
    const bg = receipt('workspace_run', 'RUN bg id=j42-dd3dad pid=42 (running >10s, outcome=pending)', false);
    journal.record(example('run', bg));
    expect(journal.pendingOperations).toBe(true);
    journal.native(event(2, { source: 'workspace', type: 'workspace.job',
      meta: { jobId: 'j42-dd3dad', phase: 'failed', outcome: 'failed' } }));
    expect(journal.summary(scope.model).recent.map(r => r.final)).toEqual(['failed', 'unavailable']);
    expect(journal.pendingOperations).toBe(false);
    const initial = example('first', { ...queued, result: 'failed' });
    const { id } = journal.register(scope, note);
    journal.record(initial);
    journal.sent(journal.candidate(initial, false)!);
    journal.record({ ...initial, id: 'repeat' });
    expect(journal.measure(scope.model, id).comparison[0].noRetry).toBe(1);
    journal.record({ ...initial, id: 'new', operation: key('different') });
    expect(journal.measure(scope.model, id).comparison[0].noRetry).toBe(0);
  });

  it('reconciles effects between sessions even after an apparently final phone error', async () => {
    journal.record(example('failed', receipt('coodock_use', JSON.stringify({
      ...mobile, phase: 'failed', outcome: 'failed',
    }), true)));
    expect(journal.pendingOperations).toBe(false);
    const events = new JsonlEventStore({ dataDir: root, run: 'r-20260411-120000-df91' });
    events.append(effect(1));
    const mem = deploymentMemory(root, undefined, false);
    const reader = reviewRuntime(file, 'shadow', mem);
    reader.attach(events);
    try {
      expect(reader.errors).toBe(0);
      expect(journal.summary(scope.model).recent).toMatchObject([{ initial: 'failed', final: 'succeeded' }]);
    } finally { reader.close(); await mem.close(); }
  });

  it('does not rescan the same unrelated archive on each restart with a pending action', async () => {
    journal.record(example('pending', { ...receipt('coodock_use', JSON.stringify({ ...mobile, state: 'queued' }), false) }));
    const history = new JsonlEventStore({ dataDir: root, run: 'demo' });
    const mem = deploymentMemory(root, undefined, false);
    for (let i = 0; i < 570; i++) history.append(event(i));
    const pages: number[] = [];
    for (let i = 0; i < 2; i++) {
      const reader = reviewRuntime(file, 'shadow', mem);
      reader.attach({
        latestCursor: () => history.latestCursor(),
        range: query => { const page = history.range(query); pages.push(page.length); return page; },
        onAppend: listener => history.onAppend(listener),
      });
      reader.close();
    }
    expect(pages).toEqual([512, 58]);
    expect(journal.lastCursor).toBe(history.latestCursor());
    await mem.close();
  });

  it('separates contract versions and pages both tools and procedure histories', () => {
    for (let i = 0; i < 14; i++) {
      const contract = 'schema-' + i;
      journal.register({ ...scope, contract }, note);
      journal.record(example('page-' + i, { contract }));
    }
    const page = journal.summary(scope.model);
    expect(page.recent).toHaveLength(6);
    expect(page.selections).toHaveLength(6);
    expect(page.totals).toMatchObject({ tasks: 1, calls: 14 });
    const second = journal.summary(scope.model, scope.tool, page.next);
    const third = journal.summary(scope.model, scope.tool, second.next);
    expect(third.recent).toHaveLength(2);
    expect(third.next).toBeUndefined();
    expect(new Set([...page.recent, ...second.recent, ...third.recent].map(row => row.contract)).size).toBe(14);
  });

  it('checks supplied Step 4 data only on the matching request, without opening notes or the journal', async () => {
    const path = join(root, 'offline.sqlite');
    const runtime = reviewRuntime(path, 'shadow', deploymentMemory(root, undefined, false));
    const [tool] = runtime.tools;
    const ctx = { role: 'main', round: 7, log: nullLogger() };
    const advice = { action: 'advise', op: 'route', events: [{ tool: 'write_file', failed: true, error: 'precheck' }] };
    const contracts = new Map<string, string>();
    const run = (args: Record<string, unknown>) => tool.handler(args, ctx);
    expect(await run(advice)).toMatchObject({ failed: true });
    runtime.begin({ model: scope.model, contracts }, 'main', ctx.round);
    expect(await run(advice)).toMatchObject({ failed: true });
    contracts.set(tool.name, 'declared');
    expect(await tool.handler(advice, { ...ctx, role: 'secondary' })).toMatchObject({ failed: true });
    expect(await tool.handler(advice, { ...ctx, round: 8 })).toMatchObject({ failed: true });
    expect(JSON.parse(String(await run(advice)))).toMatchObject({ action: 'revise-input', offline: true, onlineVerified: false });
    expect(JSON.parse(String(await run({ action: 'advise', op: 'brief', stats: {
      summary: { totalCalls: 12, realFailedCalls: 0 }, repairLoop: { callsInLoops: 0 },
      waste: { duplicateCalls: 2, emptyTail0bCount: 0 },
    } })))).toMatchObject({ topic: 'duplicate', offline: true });
    const metrics = { taskId: 'example', digest: 'revision', topic: 'duplicate', baseCalls: 1200, baseHits: 200,
      baseFailures: 30, calls: 1200, hits: 20, failures: 10, hours: 32 };
    expect(JSON.parse(String(await run({ action: 'advise', op: 'measure', metrics })))).toMatchObject({
      decision: 'incomparable_scope', requireScope: true, offline: true, onlineVerified: false,
    });
    const invalid = await run({ ...advice, metrics, token: 'private-sentinel' });
    expect(invalid).toMatchObject({ failed: true });
    expect(JSON.stringify(invalid)).not.toContain('private-sentinel');
    expect(await run({ ...advice, action: 'adopt' })).toMatchObject({ failed: true });
    runtime.close();
    expect(await run(advice)).toMatchObject({ failed: true });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(root, 'self-mem'))).toBe(false);
  });

  it('keeps disabled review out of the tool table and treats an optional database failure as local', () => {
    const mem = deploymentMemory(root, undefined, false);
    const disabled = reviewRuntime(file, 'off', mem);
    expect(disabled.tools).toEqual([]);
    disabled.close();
    const blocked = join(root, 'file');
    writeFileSync(blocked, '');
    const review = reviewRuntime(join(blocked, 'db'), 'active', mem);
    review.attach(new JsonlEventStore({ dataDir: root, run: 'test' }));
    expect(review.errors).toBe(1);
    review.close();
  });
});
