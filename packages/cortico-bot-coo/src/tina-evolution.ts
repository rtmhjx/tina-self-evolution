import { createSelfEvoHook, type Mode } from 'cortico-self-evo/hook';
import type { ResponseClient } from 'cortico/core/generation.ts';
import type { ToolDef } from 'cortico/core/types.ts';
import { inputItem, itemText, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { reflexDb } from './tina-paths.ts';

export interface EvolutionConfig { mode?: Mode }

function lastUserText(context: readonly ContextRecord[]): string {
  for (let i = context.length - 1; i >= 0; i--) {
    const { item } = context[i];
    if (item.type === 'message' && item.role === 'user') return itemText(item);
  }
  return '';
}

/**
 * A single Coo main session issues tool calls between requests. The Core owns provider selection,
 * streaming and fork bindings. Only the main request's final user message or tool result can change.
 */
export function deploymentEvolution(dataDir: string, config?: EvolutionConfig) {
  const mode = config?.mode === 'active' || config?.mode === 'off' ? config.mode : 'shadow';
  const hook = createSelfEvoHook({ mode, dbPath: reflexDb(dataDir) });
  let detach: (() => void) | undefined;
  let sessionId = 'main';

  function attach(client: ResponseClient) {
    if (mode === 'off' || detach) return;
    const original = client.respond;
    const respond: ResponseClient['respond'] = (request, options) => {
      const context = options?.context;
      if (!options?.diagnostic && options?.role === 'main' && context?.length
        && Array.isArray(request.input) && request.input.length === context.length) {
        sessionId = options.sessionId ?? options.role;
        const last = context[context.length - 1];
        const canAppend = last.item.type === 'function_call_output'
          || (last.item.type === 'message' && last.item.role === 'user');
        const result = hook.beforeRequest({
          sessionId, role: options.role, spec: options.nativeSpec ?? { model: request.model ?? 'unknown' },
          activeTools: (request.tools ?? []).flatMap((tool) => tool.type === 'function' ? [tool.name] : []),
          userText: lastUserText(context),
          // Keep the prefix, older messages and reasoning records out of the adapter.
          outbound: canAppend ? [last] : [],
        });
        if (result.mutated) {
          request = { ...request, input: [...request.input.slice(0, -1), ...result.outbound.map(inputItem)] };
          options = { ...options, context: [...context.slice(0, -1), ...result.outbound] };
        }
      }
      return original.call(client, request, options);
    };
    client.respond = respond;
    detach = () => { if (client.respond === respond) client.respond = original; };
  }

  function observe(tool: ToolDef): ToolDef {
    if (mode === 'off') return tool;
    return {
      ...tool,
      async handler(args, ctx) {
        if (ctx.role !== 'main' || !detach) return tool.handler(args, ctx);
        const id = sessionId;
        const report = (receipt: string, failed?: boolean) => {
          // Memory text and search queries have no role in procedural learning.
          const memory = tool.name.startsWith('mem_') || tool.name === 'self_memory_patch';
          hook.afterTool({
            sessionId: id, tool: tool.name, failed,
            args: memory ? {} : args, receipt: memory ? '' : receipt,
          });
        };
        try {
          const out = await tool.handler(args, ctx);
          if (typeof out === 'string') report(out);
          else report(out?.text ?? '', out?.failed);
          return out;
        } catch (error) {
          report(error instanceof Error ? error.message : '', true);
          throw error;
        }
      },
    };
  }

  return {
    attach, observe,
    status() {
      const { beforeCalls, afterCalls, activeInjected, shadowLogged, failOpenErrors } = hook.getStats();
      return { mode, beforeCalls, afterCalls, activeInjected, shadowLogged, failOpenErrors };
    },
    close() {
      detach?.();
      detach = undefined;
      hook.close();
    },
  };
}
