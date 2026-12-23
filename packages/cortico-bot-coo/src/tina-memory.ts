import { createCorticoSelfMemFacet } from 'cortico-self-mem/cortico';
import { createSelfMemToolkitV2 } from 'cortico-self-mem/tools';
import type { PrefixSegment, ToolDef, ToolDescribe } from 'cortico/core/types.ts';
import { CANVAS_HEADING, MEMORY_FIELDS, MEMORY_TOOLS } from './model-text.ts';
import { hasExternalGitTarget, memoryOptions } from './tina-paths.ts';

export interface MemoryConfig {
  enabled?: boolean;
  allowSelfPatch?: boolean;
}

// Expose the local notes surface only. No raw sources, original messages, reasoning or other agents.
const hidden = new Set(['detail', 'around', 'channel', 'agentId', 'unreferenced', 'scope']);
export const memoryDescriptions: ToolDescribe[] = createSelfMemToolkitV2(null).declarations.map(({ name, tags, parameters }) => {
  const properties = Object.fromEntries(Object.entries(parameters.properties)
    .filter(([key]) => !hidden.has(key))
    .map(([key, { description: _description, ...schema }]) => [
      key, MEMORY_FIELDS[key] ? { ...schema, description: MEMORY_FIELDS[key] } : schema,
    ]));
  return {
    name, description: MEMORY_TOOLS[name], parameters: { ...parameters, properties },
    tags: tags.filter((tag): tag is 'read' | 'write' => tag === 'read' || tag === 'write'),
  };
});

/** No turn collector is attached. A tool invocation is the only source of new notes. */
export function deploymentMemory(dataDir: string, config: MemoryConfig | undefined, gitAvailable: boolean) {
  const enabled = config?.enabled !== false && gitAvailable && !hasExternalGitTarget();
  const canvas = enabled && config?.allowSelfPatch === true;
  let facet: ReturnType<typeof createCorticoSelfMemFacet> | undefined;
  const open = () => (facet ??= createCorticoSelfMemFacet(memoryOptions(dataDir, canvas)));
  const tools: ToolDef[] = enabled ? memoryDescriptions
    .filter(({ name }) => canvas || name !== 'self_memory_patch')
    .map((desc) => ({
      ...desc,
      handler: async (args) => {
        const tool = open().tools.find(({ name }) => name === desc.name)!;
        // The model can send undeclared arguments even when its schema omits them.
        const allowed = desc.parameters.properties as Record<string, unknown>;
        const input = Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(allowed, key)));
        if (desc.name === 'mem_search') input.scope = 'notes';
        return tool.handler(input);
      },
    })) : [];
  return {
    enabled, tools,
    async prefix(): Promise<PrefixSegment[]> {
      if (!canvas) return [];
      // A failed optional store must leave Coo's workspace and session usable.
      try {
        const { text } = await open().mem.getSystemBlock({
          agentId: 'coo', forceRefresh: true, includeFooter: false, includePulse: false,
        });
        return [{ title: 'SELF.md', text: CANVAS_HEADING + text }];
      } catch {
        return [];
      }
    },
    async close() {
      if (!facet) return;
      // In SelfMem 3.5.1 a dirty WAL needs a checkpoint before close marks the store closed.
      try { await facet.mem.flushAllLedgers(); }
      finally { await facet.close(); }
    },
  };
}
