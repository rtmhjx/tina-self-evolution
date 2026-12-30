/** Match each call to the request that advertised it, including calls dispatched during streaming. */
import { randomUUID } from 'node:crypto';
import type { SessionLog } from 'cortico/core/session.ts';
import { Dispatch } from './dispatch.ts';
import type { EventEnvelope, EventStoreReader, ToolCallContext } from 'cortico/core/types.ts';
import type { Mode } from 'cortico-self-evo/hook';
import type { deploymentMemory } from '../tina-memory.ts';
import { delivery, failureGroup, key, receipt, target, type Case } from './facts.ts';
import { Journal, type Offer, type Sample } from './journal.ts';
import { reviewDescription, reviewTool, type Surface } from './tool.ts';

type EventSource = Pick<EventStoreReader, 'latestCursor' | 'range'> & { onAppend(cb: (event: EventEnvelope) => void): void };
type Memory = ReturnType<typeof deploymentMemory>;

export interface RequestScope extends Surface {
  session: string;
  turn: string;
  task: Case;
  dispatch: Dispatch;
}

type Seen = { sample: Sample; call: string };

export function offerText(offer: Offer): string {
  return `[Local procedure for ${offer.tool}] mem_read ${JSON.stringify({ ref: offer.ref, rev: offer.rev })}`;
}

export function reviewRuntime(dbPath: string, mode: Mode, memory: Memory) {
  const run = randomUUID();
  let journal: Journal | undefined;
  let task: Case | undefined;
  let failures = new Map<string, Seen>();
  let previous = new Map<string, Seen>();
  let errors = 0;
  let closed = false;
  let source: EventSource | undefined;
  let active: { round?: number; scope: RequestScope } | undefined;
  const open = () => {
    if (closed || mode === 'off') throw new Error('Review is inactive.');
    return journal ??= new Journal(dbPath);
  };
  const scope = (ctx: ToolCallContext) => ctx.role === 'main' && active?.round === ctx.round ? active?.scope : undefined;
  const tools = mode === 'off' ? [] : [reviewTool({ mode, memory, journal: open, scope })];

  function guard<T>(action: () => T): T | undefined {
    if (closed || mode === 'off') return;
    try { return action(); }
    catch { errors++; }
  }

  function attach(events: EventSource, session?: Pick<SessionLog, 'onAppend'>) {
    guard(() => {
      const store = open();
      store.recording(mode);
      // The last known result can still be superseded by an effect after a restart.
      // Only read the unexamined suffix, and only for a deployment with an operation.
      const end = events.latestCursor();
      source = events;
      if (store.tracksOperations) {
        for (let fromCursor = store.lastCursor + 1; fromCursor <= end; fromCursor += 512) {
          const toCursor = Math.min(end, fromCursor + 511);
          for (const event of events.range({ fromCursor, toCursor })) store.native(event);
          store.checkpoint(toCursor);
        }
      } else store.checkpoint(end);
    });
    if (mode === 'off') return;
    session?.onAppend(record => guard(() => {
      const request = active?.scope;
      const skip = request?.dispatch.observe(record);
      if (request && skip) open().skipped(key(request.turn, skip.call), request.model, skip.reason);
    }));
    events.onAppend(event => {
      if (event.type === 'coo_mobile.native_receipt' || event.type === 'workspace.job') guard(() => open().native(event));
    });
  }

  function begin(surface: Surface, sessionId: string, round?: number): RequestScope {
    const session = key(run, sessionId, surface.model, task?.id ?? randomUUID());
    const turn = key(session, round, randomUUID());
    const current: RequestScope = {
      ...surface, turn, session, dispatch: new Dispatch(),
      task: task ?? { id: turn, basis: 'unassigned', source: 'unverified', reply: 'none' },
    };
    previous = failures;
    failures = new Map();
    active = { round, scope: current };
    return current;
  }

  function result(
    ctx: ToolCallContext, request: RequestScope, name: string, args: Record<string, unknown>,
    text: string, failed: boolean, duration: number,
  ) {
    if (!ctx.callId || ctx.round === undefined || name === 'end_turn' || name === reviewDescription.name) return;
    const contract = request.contracts.get(name);
    if (!contract) return;
    const fact = receipt(name, text, failed, args, ctx.callId);
    const sample: Sample = {
      model: request.model, tool: name, contract,
      id: key(request.turn, ctx.callId), target: target(name, args),
      task: request.task, round: ctx.round, duration, ...fact,
      ...(fact.result === 'failed' ? { failureGroup: failureGroup(text) } : {}),
    };
    const store = open();
    store.record(sample);
    if (name === 'mem_read' && !failed) {
      const { ref, rev } = JSON.parse(text);
      if (typeof ref === 'string' && typeof rev === 'string') store.recall(request.model, request.task.id, { ref, rev });
    }
    if (task?.id !== sample.task.id || active?.scope !== request) return;
    // When several tools return together, ignore a failure followed by a same-target retry.
    failures.delete(sample.target);
    if (sample.result === 'failed') failures.set(sample.target, { sample, call: ctx.callId });
  }

  function failedCall(request: RequestScope, call: string): Sample | undefined {
    if (!memory.enabled || !request.contracts.has('mem_read')) return;
    const seen = [...previous.values()].find(item => item.call === call);
    if (!seen) return;
    const { sample } = seen;
    if (sample.model !== request.model || sample.task.id !== request.task.id
      || sample.contract !== request.contracts.get(sample.tool)) return;
    return sample;
  }

  function candidate(request: RequestScope, call: string): Offer | undefined {
    const sample = failedCall(request, call);
    if (sample) return open().candidate(sample, mode === 'shadow');
  }

  function inquiry(request: RequestScope, call: string) {
    if (mode !== 'active' || !request.contracts.has('mem_note') || !request.contracts.has(reviewDescription.name)) return;
    const sample = failedCall(request, call);
    if (!sample) return;
    const unit = sample.task.basis === 'task' ? 'tasks' : 'deliveries';
    return {
      text: `[Local review] ${sample.tool} failed on separate ${unit}. Check for a shared cause. A tested fix can be saved with mem_note and tried via tina_review.`,
      prepare: () => open().inviteOnce(sample),
    };
  }

  return {
    tools, scope, attach, begin, guard, result, candidate, inquiry,
    sent(offer: Offer, status: 'started' | 'completed' = 'completed', combined = false) {
      return guard(() => open().sent(offer, status, combined));
    },
    finish(offer: Offer, completed: boolean, tokens: number | null) {
      guard(() => open().finish(offer, completed, tokens));
    },
    delivered(events: EventEnvelope[]) {
      guard(() => {
        const next = delivery(events);
        if (!next) return;
        // A new external delivery changes attribution even inside a running batch.
        task = next;
        failures.clear();
        previous.clear();
      });
    },
    end() {
      task = undefined;
      failures.clear();
      previous.clear();
      active = undefined;
    },
    get errors() { return errors; },
    close() {
      if (journal && source && !errors) guard(() => journal!.checkpoint(source!.latestCursor()));
      source = undefined;
      closed = true;
      active = undefined;
      journal?.close();
      journal = undefined;
    },
  };
}
