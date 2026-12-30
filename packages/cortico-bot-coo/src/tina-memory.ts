import { createCorticoSelfMemFacet } from 'cortico-self-mem/cortico';
import { createSelfMemToolkitV2 } from 'cortico-self-mem/tools';
import type { PrefixSegment, ToolDef, ToolDescribe } from 'cortico/core/types.ts';
import { CANVAS_HEADING, MEMORY_FIELDS, MEMORY_TOOLS } from './model-text.ts';
import { ReviewInputError } from './review/error.ts';
import { hasExternalGitTarget, memoryOptions } from './tina-paths.ts';

export interface MemoryConfig {
  enabled?: boolean;
  allowSelfPatch?: boolean;
}

type Store = ReturnType<typeof createCorticoSelfMemFacet>;

// No raw sources, original messages, reasoning or other agents. Keep write
// selectors and deletion semantics in the Self-Mem schema, down to the model.
const hidden = new Set(['detail', 'around', 'channel', 'agentId', 'unreferenced', 'scope']);
export const memoryDescriptions: ToolDescribe[] = createSelfMemToolkitV2(null).declarations.map(({ name, tags, parameters }) => {
  const properties = Object.fromEntries(Object.entries(parameters.properties)
    .filter(([key]) => !hidden.has(key))
    .map(([key, schema]) => [
      key, MEMORY_FIELDS[key] ? { ...schema, description: MEMORY_FIELDS[key] } : schema,
    ]));
  return {
    name, description: MEMORY_TOOLS[name], parameters: { ...parameters, properties },
    tags: tags.filter((tag): tag is 'read' | 'write' => tag === 'read' || tag === 'write'),
  };
});

function failure(error: string, message: string, currentRevision?: string) {
  return { failed: true as const, text: JSON.stringify({ ok: false, error, message, currentRevision }) };
}

function memoryError(cause: unknown) {
  const { code, message, currentRevision } = (cause ?? {}) as Record<string, unknown>;
  // System errors may contain absolute paths or request data. Only project
  // validation errors can safely explain a corrective action to the caller.
  if (typeof code !== 'string' || !/^[A-Z]+_[A-Z_]+$/.test(code)
    || /^(ERR_|SQLITE_|HTTP_|GIT_)/.test(code) || typeof message !== 'string') {
    return failure('MEMORY_UNAVAILABLE', 'The memory operation failed. Check the store before retrying.');
  }
  return failure(code, message, typeof currentRevision === 'string' ? currentRevision : undefined);
}

export interface MemoryHost {
  open(): Pick<Store, 'tools'>;
  close(): Promise<void>;
  prefix?(): Promise<PrefixSegment[]>;
  shared?: boolean;
  readOnly?: boolean;
}

/** Both the desktop and a swarm call the same adapter. The latter supplies a
 * remote store, so a worker cannot accidentally pin a note in a second database. */
export function bindMemory(host?: MemoryHost) {
  const canvas = Boolean(host?.prefix && !host.shared);
  const shared = host?.shared;
  const tools: ToolDef[] = host ? memoryDescriptions
    .filter(({ name, tags }) => (canvas || name !== 'self_memory_patch') && !(host.readOnly && tags.includes('write')))
    .map(desc => {
      let description = desc.description;
      if (desc.name === 'mem_read') {
        if (shared) description = 'Read a shared note or bookmark. Use rev for a pinned note and nextOffset to continue.';
        if (canvas) description += ' SELF.md is also available.';
      } else if (shared && desc.name === 'mem_note') {
        description = 'Save a group note or todo. Create with content. Edit by id. Visible to every node in this group.';
      } else if (shared && desc.name === 'mem_search') {
        description = 'Find group notes and todos. Omit query for recent entries. Use nextCursor for another page.';
      } else if (shared && desc.name === 'mem_ledger') {
        description = 'Read or update this node’s ledger. Use expectedRevision from the last read to detect concurrent edits.';
      }
      return {
        ...desc, description,
        handler: async (args) => {
          const allowed = desc.parameters.properties as Record<string, unknown>;
          const input: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(args)) {
            if (Object.hasOwn(allowed, key)) input[key] = value;
            // Dropping "oldText", for example, would turn a targeted replace
            // into an operation on the entire ledger. Fail before opening it.
            else if (desc.tags.includes('write')) return failure('UNKNOWN_FIELD', 'Undeclared field: ' + key);
          }
          if (desc.name === 'mem_search') input.scope = 'notes';
          if (desc.name === 'mem_read') {
            const ref = String(input.ref ?? '');
            const note = /^note:[A-Za-z0-9._-]+$/.test(ref);
            const available = shared ? /^(bookmark|L\d+):[A-Za-z0-9._-]+$/.test(ref)
              : ref === 'bot:coo' || (canvas && ref === 'SELF.md');
            if (!note && !available) return failure('UNKNOWN_LOCAL_REFERENCE', 'Use an available memory reference.');
          }
          try {
            const tool = host.open().tools.find(t => t.name === desc.name)!;
            return await tool.handler(input);
          } catch (cause) { return memoryError(cause); }
        },
      };
    }) : [];
  return {
    enabled: Boolean(host), tools,
    /** Pin a real note revision. Only the identifier and commit leave the notes service. */
    async pin(ref: string, rev?: string) {
      if (!host || !/^note:[A-Za-z0-9._-]+$/.test(ref) || (rev !== undefined && !/^[a-f0-9]{7,64}$/i.test(rev))) {
        throw new ReviewInputError('Expected an available note and optional Git revision.');
      }
      const read = host.open().tools.find(t => t.name === 'mem_read')!;
      const note = await read.handler({ ref, rev, maxChars: 512 }).then(JSON.parse).catch(() => null);
      const actual = String(note?.rev ?? '').toLowerCase();
      const wanted = rev?.toLowerCase();
      if (note?.ref !== ref || !/^[a-f0-9]{7,64}$/.test(actual)
        || (wanted && !actual.startsWith(wanted) && !wanted.startsWith(actual))) {
        throw new ReviewInputError('No such note revision.');
      }
      return { ref, rev: actual };
    },
    async prefix() { return await host?.prefix?.() ?? []; },
    async close() { await host?.close(); },
  };
}

/** No turn collector is attached. A tool invocation is the only source of new notes. */
export function deploymentMemory(dataDir: string, config: MemoryConfig | undefined, gitAvailable: boolean) {
  if (config?.enabled === false || !gitAvailable || hasExternalGitTarget()) return bindMemory();
  const canvas = config?.allowSelfPatch === true;
  let facet: Store | undefined;
  const open = () => (facet ??= createCorticoSelfMemFacet(memoryOptions(dataDir, canvas)));
  return bindMemory({
    open,
    async close() { await facet?.close(); },
    prefix: canvas ? async () => {
      // A failed optional store must leave Coo's workspace and session usable.
      try {
        const { text } = await open().mem.getSystemBlock({
          agentId: 'coo', forceRefresh: true, includeFooter: false, includePulse: false,
        });
        return [{ title: 'SELF.md', text: CANVAS_HEADING + text }];
      } catch { return []; }
    } : undefined,
  });
}
