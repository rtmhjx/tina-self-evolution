/** Bot API for reviewing evidence and trying a revision of a local procedure. */
import type { ToolCallContext, ToolDef, ToolDescribe } from 'cortico/core/types.ts';
import { reviewStep4, type Step4Args } from 'cortico-self-evo/review';
import type { Mode } from 'cortico-self-evo/hook';
import type { deploymentMemory } from '../tina-memory.ts';
import { ReviewInputError } from './error.ts';
import type { Journal } from './journal.ts';

const readActions = ['summary', 'advise'];
const actions = [...readActions, 'try', 'measure', 'adopt', 'retire', 'undo'];
const advice = 'advise checks supplied data offline. Pair op with one input: brief/stats, route/events or measure/metrics.';
const inputs = {
  op: { type: 'string', enum: ['brief', 'route', 'measure'] },
  stats: { type: 'object', description: 'summary {totalCalls,realFailedCalls}, repairLoop {callsInLoops}, waste {duplicateCalls,emptyTail0bCount}.' },
  events: { type: 'array', items: { type: 'object' }, description: 'Ordered receipts from one task. Include tool and receipt.' },
  metrics: { type: 'object', description: 'taskId, digest, topic, baseCalls, baseHits, baseFailures, calls, hits, failures, hours. For comparison include baseScope and sampleScope with stream, model, unit and build.' },
};
export const reviewDescription: ToolDescribe = {
  name: 'tina_review',
  description: 'summary lists results and repeated failures by tool. try pins a note for a tool. active offers references after failures. measure compares retries. adopt, retire and undo use change. Page with next as offset. ' + advice,
  tags: ['read', 'write'],
  parameters: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { type: 'string', enum: actions },
      ...inputs,
      offset: { type: 'integer', minimum: 0 },
      tool: { type: 'string', description: 'Tool name. Optional for summary.' },
      ref: { type: 'string', description: 'note:ID from mem_note or mem_search.' },
      rev: { type: 'string', description: 'Git revision. Defaults to the current note.' },
      id: { type: 'string', description: 'Procedure id from summary or try.' },
      change: { type: 'integer', minimum: 1, description: 'Current selection number from summary.' },
    },
  },
};

export interface Surface {
  model: string;
  contracts: ReadonlyMap<string, string>;
}

function argument(value: unknown, name: string): string {
  if (typeof value === 'string' && value.length) return value;
  throw new ReviewInputError(`Expected ${name}.`);
}

export function reviewTool(opts: {
  mode: Mode;
  memory: ReturnType<typeof deploymentMemory>;
  journal: () => Journal;
  scope: (ctx: ToolCallContext) => Surface | undefined;
}): ToolDef {
  const hasNotes = opts.memory.enabled;
  const available = hasNotes ? reviewDescription : {
    ...reviewDescription,
    description: 'Review results for this model. Page with next as offset. ' + advice,
    tags: ['read'] as const,
    parameters: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: readActions }, ...inputs,
      offset: { type: 'integer', minimum: 0 }, tool: { type: 'string' } }, required: ['action'] },
  };

  async function run(args: Record<string, unknown>, ctx: ToolCallContext) {
    const scope = opts.scope(ctx);
    if (!scope) throw new ReviewInputError('No matching model request.');
    const { model, contracts } = scope;
    if (args.action === 'advise') {
      if (opts.mode === 'off' || !contracts.has(reviewDescription.name)) throw new ReviewInputError('Review is unavailable.');
      // Run before opening the journal. Input is supplied by the caller, never measured evidence.
      const { action: _, ...request } = args;
      try {
        return reviewStep4(request as Step4Args, { requireScope: true });
      } catch {
        throw new ReviewInputError('Invalid Step 4 input. Supply one matching op and payload.');
      }
    }
    if (Object.keys(inputs).some(key => Object.hasOwn(args, key))) throw new ReviewInputError('Use advise with Step 4 inputs.');
    const store = opts.journal();
    const offset = args.offset ?? 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new ReviewInputError('Invalid offset.');
    if (args.action === 'summary') {
      const filter = args.tool === undefined ? undefined : argument(args.tool, 'a tool name');
      const { recent, selections, totals, skipped, inquiries, next } = store.summary(model, filter, offset);
      const methods = hasNotes ? selections.map(({ contract, ...item }) =>
        ({ ...item, mounted: contracts.get(String(item.tool)) === contract })) : [];
      return { mode: opts.mode, totals, skipped, next, methods,
        inquiries: inquiries.map(({ contract, promptPrepared, ...item }) => ({
          ...item, promptPrepared: Boolean(promptPrepared), mounted: contracts.get(String(item.tool)) === contract,
        })),
        recent: recent.map(({ contract, ...item }) => ({ ...item, mounted: contracts.get(String(item.tool)) === contract })) };
    }
    if (!hasNotes) throw new ReviewInputError('Local notes unavailable.');
    if (args.action === 'measure') return store.measure(model, argument(args.id, 'a procedure id'), offset);
    const tool = argument(args.tool, 'a mounted tool');
    const contract = contracts.get(tool);
    if (!contract || tool === reviewDescription.name) throw new ReviewInputError('Expected a mounted target tool.');
    const binding = { model, tool, contract };
    if (args.action === 'try') {
      const note = await opts.memory.pin(argument(args.ref, 'note:ID'),
        args.rev === undefined ? undefined : argument(args.rev, 'a Git revision'));
      return store.register(binding, note);
    }
    if (args.action !== 'adopt' && args.action !== 'retire' && args.action !== 'undo') throw new ReviewInputError('Unknown action.');
    if (!Number.isSafeInteger(args.change)) throw new ReviewInputError('Expected the current change number.');
    return store.change(binding, Number(args.change),
      args.action === 'adopt' ? 'adopted' : args.action === 'retire' ? 'retired' : 'undo');
  }

  return {
    ...available,
    async handler(args, ctx) {
      try {
        return JSON.stringify(await run(args, ctx));
      } catch (error) {
        // A local Git/SQLite diagnostic may contain paths. Expose the contract error only.
        const message = error instanceof ReviewInputError ? error.message : 'Local review unavailable.';
        return { failed: true, text: JSON.stringify({ error: message }) };
      }
    },
  };
}
