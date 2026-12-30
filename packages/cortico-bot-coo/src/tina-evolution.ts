/**
 * Core owns session history, providers and streaming. The Bot adds transient guidance
 * to the last outbound record and joins its own tool observations by Core round.
 */
import { createSelfEvoHook, type Mode } from 'cortico-self-evo/hook';
import type { Generation, ResponseClient } from 'cortico/core/generation.ts';
import { currentAnchors } from 'cortico/core/log-context.ts';
import type { ToolDef } from 'cortico/core/types.ts';
import { inputItem, itemText, withText, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { memoryTool, modelKey, toolKey } from './review/facts.ts';
import type { Offer } from './review/journal.ts';
import { offerText, reviewRuntime } from './review/runtime.ts';
import type { deploymentMemory } from './tina-memory.ts';
import { reflexDb, reviewDb } from './tina-paths.ts';

/** Count all billed attempts for this request only, and keep missing meters distinct from a zero. */
function tokens({ attempts }: Generation): number | null {
  const totals = attempts.filter(a => a.purpose !== 'diagnostic').map(a => a.meters.total);
  if (!totals.length || totals.some(n => n === null || !Number.isSafeInteger(n) || n < 0)) return null;
  return totals.reduce<number>((sum, n) => sum + n!, 0);
}

export interface EvolutionConfig {
  mode?: Mode;
  /** Advice limits apply within one model, task and session. They never stop a tool call. */
  maxTokensPerSession?: number | null;
  maxCardsPerRound?: number;
}

function lastUserText(context: readonly ContextRecord[]): string {
  for (let i = context.length - 1; i >= 0; i--) {
    const { item } = context[i];
    if (item.type === 'message' && item.role === 'user') return itemText(item);
  }
  return '';
}

export function deploymentEvolution(
  dataDir: string, config: EvolutionConfig | undefined, memory: ReturnType<typeof deploymentMemory>,
  provider: () => string,
) {
  const mode = config?.mode === 'active' || config?.mode === 'off' ? config.mode : 'shadow';
  const hook = createSelfEvoHook({
    mode, dbPath: reflexDb(dataDir),
    maxTokensPerSession: config?.maxTokensPerSession, maxCardsPerRound: config?.maxCardsPerRound,
  });
  const review = reviewRuntime(reviewDb(dataDir), mode, memory);
  let detach: (() => void) | undefined;

  function attach(client: ResponseClient, ...sources: Parameters<typeof review.attach>) {
    if (mode === 'off' || detach) return;
    review.attach(...sources);
    const original = client.respond;
    const respond: ResponseClient['respond'] = async (request, options) => {
      const context = options?.context;
      const input = request.input;
      if (options?.diagnostic || options?.role !== 'main' || !context?.length
        || !Array.isArray(input) || input.length !== context.length) {
        return original.call(client, request, options);
      }

      const patch = review.guard(() => {
        const spec = options?.nativeSpec ?? { model: request.model ?? 'unknown' };
        const model = modelKey(provider(), spec);
        const contracts = new Map<string, string>();
        for (const tool of request.tools ?? []) {
          if (tool.type === 'function') contracts.set(tool.name, toolKey({
            name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {},
          }));
        }
        const turn = review.begin({ model, contracts }, options?.sessionId ?? 'main', currentAnchors().round);
        const last = context[context.length - 1];
        const canAppend = (last.item.type === 'function_call_output' && typeof last.item.output === 'string')
          || (last.item.type === 'message' && last.item.role === 'user');
        const result = hook.beforeRequest({
          sessionId: turn.session, turnId: turn.turn, role: 'main', spec, modelFamily: model,
          taskId: turn.task.basis === 'task' ? turn.task.id : null,
          activeTools: [...contracts.keys()], userText: lastUserText(context),
          outbound: canAppend ? [last] : [],
        });
        const edits = new Map<number, ContextRecord>();
        if (result.mutated && canAppend) edits.set(context.length - 1, result.outbound[0]);
        let offer: Offer | undefined;
        // One request can carry many tool results. Attach to the matching call, never to a later result.
        for (let i = context.length - 1; i >= 0; i--) {
          const { item } = context[i];
          if (item.type !== 'function_call_output') break;
          if (typeof item.output !== 'string') continue;
          const candidate = review.candidate(turn, item.call_id);
          if (!candidate) continue;
          const show = candidate.arm === 'reference' || candidate.arm === 'adopted';
          const record = () => Boolean(review.sent(candidate, 'started', result.mutated));
          if (candidate.arm === 'shadow' ? !record() : !result.admit?.(offerText(candidate), record, show)) continue;
          offer = candidate;
          if (show) {
            const current = edits.get(i) ?? context[i];
            edits.set(i, withText(current, itemText(current.item) + '\n' + offerText(offer)));
          }
          break;
        }
        // Borrow an existing follow-up request. A fresh failure never starts
        // a timer, creates an extra turn or adds recurring prefix instructions.
        if (!offer && !result.mutated) {
          for (let i = context.length - 1; i >= 0; i--) {
            const { item } = context[i];
            if (item.type !== 'function_call_output') break;
            if (typeof item.output !== 'string') continue;
            const question = review.inquiry(turn, item.call_id);
            if (!question || !result.admit?.(question.text, question.prepare)) continue;
            edits.set(i, withText(context[i], itemText(item) + '\n' + question.text));
            break;
          }
        }
        return { offer, edits };
      });
      if (patch?.edits.size) {
        const outgoing = [...input], records = [...context];
        for (const [i, record] of patch.edits) {
          outgoing[i] = inputItem(record);
          records[i] = record;
        }
        request = { ...request, input: outgoing };
        options = { ...options, context: records };
      }
      const offer = patch?.offer;
      if (!offer) return original.call(client, request, options);
      try {
        const generation = await original.call(client, request, options);
        review.guard(() => review.finish(offer, generation.response.status === 'completed', tokens(generation)));
        return generation;
      } catch (error) {
        review.finish(offer, false, null);
        throw error;
      }
    };
    client.respond = respond;
    detach = () => { if (client.respond === respond) client.respond = original; };
  }

  function observe(tool: ToolDef): ToolDef {
    if (mode === 'off') return tool;
    return {
      ...tool,
      async handler(args, ctx) {
        const turn = review.scope(ctx);
        if (!detach || !turn) return tool.handler(args, ctx);
        if (ctx.callId) turn.dispatch.ran(ctx.callId);
        const start = performance.now();
        const report = (text: string, failed = false) => review.guard(() => {
          const privateTool = memoryTool(tool.name) || tool.name === 'tina_review' || tool.name === 'review_delivery';
          hook.afterTool({
            sessionId: turn.session, turnId: turn.turn, callId: ctx.callId, tool: tool.name, failed,
            taskId: turn.task.basis === 'task' ? turn.task.id : null,
            args: privateTool ? {} : args, receipt: privateTool ? '' : text,
          });
          review.result(ctx, turn, tool.name, args, text, failed, performance.now() - start);
        });
        try {
          const out = await tool.handler(args, ctx);
          if (typeof out === 'string') report(out);
          else report(out?.text ?? '', out?.failed || typeof out?.text !== 'string');
          return out;
        } catch (error) {
          report('', true);
          throw error;
        }
      },
    };
  }

  return {
    attach, observe, tools: review.tools, delivered: review.delivered, end: review.end,
    status() {
      const { beforeCalls, afterCalls, activeInjected, shadowLogged, failOpenErrors, observedRetries, independentSamples } = hook.getStats();
      return { mode, beforeCalls, afterCalls, activeInjected, shadowLogged, failOpenErrors,
        observedRetries, independentSamples, reviewErrors: review.errors };
    },
    close() {
      detach?.();
      detach = undefined;
      review.close();
      hook.close();
    },
  };
}
