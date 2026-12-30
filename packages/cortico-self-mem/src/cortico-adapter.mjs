import { SelfMem } from './core.mjs';
import { capturedRecord } from './capture-filter.mjs';
import { textOf } from './handoff-format.mjs';
import { createSelfMemToolkit } from './tools.mjs';
import { describeMemoryTools } from './model-text.mjs';

export function createCorticoSelfMemFacet({
  mem,
  sharedMem = null,
  dataDir = '',
  authorityDir = '',
  deviceDir = '',
  agentId = 'default-agent',
  canvasFilename,
  maxSelfChars = 16000,
  pulseLimit = 6,
  captureReasoning = true,
  sharedSourcesDb,
  ledgerMode,
  toolSurface = 'v1',
  allowSelfPatch = true,
  allowCrossLedgerWrite = toolSurface === 'v1',
} = {}) {
  const ownsMem = !mem;
  const store = mem || new SelfMem({
    sharedMem,
    dataDir,
    authorityDir,
    deviceDir,
    defaultBotId: agentId,
    ...(canvasFilename !== undefined ? { canvasFilename } : {}),
    maxSelfChars,
    pulseLimit,
    sharedSourcesDb,
    ...(ledgerMode !== undefined ? { ledgerMode } : {}),
  });

  const toolkit = createSelfMemToolkit(store, { agentId, toolSurface, allowSelfPatch, allowCrossLedgerWrite });
  const corticoTools = toolkit.declarations.map((decl) => ({
    ...decl,
    execute: decl.handler,
    handler: async (args = {}) => {
      const res = await decl.handler(args);
      return typeof res === 'string' ? res : JSON.stringify(res);
    },
  }));

  const guide = () => describeMemoryTools(corticoTools, store.canvasFilename, agentId);
  return {
    mem: store,
    toolkit,
    toolSurface,
    allowCrossLedgerWrite: allowCrossLedgerWrite === true,
    tools: corticoTools,

    async buildSystemPrompt({ seed = '', sessionId = 'main', forceRefresh = false } = {}) {
      const snap = await store.getSystemBlock({ sessionId, agentId, forceRefresh });
      return [seed.trim(), guide(), snap.text].filter(Boolean).join('\n\n');
    },

    async buildSystemSegments({ seed = '', sessionId = 'main', forceRefresh = false, worlds = [] } = {}) {
      const snap = await store.getSystemBlock({ sessionId, agentId, forceRefresh });
      const segments = [];
      if (seed && seed.trim()) segments.push({ title: 'Deployment seed', text: seed });
      segments.push({ title: 'Memory tools', text: guide(), sourceKey: 'selfMem.tools' });
      segments.push({ title: 'Memory canvas', text: snap.text });
      for (const w of worlds) {
        segments.push({ title: w.id, text: w.envPrompt, ...(w.sourceKey ? { sourceKey: w.sourceKey } : {}) });
      }
      return { headCommit: snap.headCommit, segments };
    },

    async onSessionCompact(sessionId = 'main') {
      return await store.refreshSession(sessionId, { agentId });
    },

    async ingestTurn({ sessionId = 'main', channel = 'cortico', messages = [] } = {}) {
      const receipts = [];
      for (const message of messages) {
        if (!message || ['system', 'developer'].includes(message.role)) continue;
        const m = capturedRecord(message, captureReasoning);
        const content = textOf({ item: m });
        const reasoning = m.reasoning || m.thinking || null;
        receipts.push(await store.ingestSource({
          sourceId: m.id ? `${channel}_${agentId}_${sessionId}_${m.id}` : undefined,
          agentId,
          sessionId,
          channel,
          role: m.role || 'user',
          content,
          reasoning,
          original: m,
          kind: m.role ? 'conversation' : 'context',
          ...(m.createdAt || m.ts ? { createdAt: m.createdAt || m.ts } : {}),
        }));
      }
      return receipts;
    },

    async status() {
      return { agentId, ...(await store.stats({ excludeAgent: agentId })) };
    },

    async close() {
      if (ownsMem && typeof store.close === 'function') await store.close();
    },
  };
}
