#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { mcpOptions, parseFlags } from './cli-options.mjs';
import { describeMemoryTools } from './model-text.mjs';
import { fileURLToPath } from 'node:url';
import { SelfMem } from './core.mjs';
import { RemoteSelfMemClient } from './http-server.mjs';
import { createSelfMemToolkit } from './tools.mjs';

const SERVER_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '4.0.0';
  } catch {
    return '4.0.0';
  }
})();

// External MCP clients get the per-window ledger and a concise usage guide by
// default; starter context stays opt-in (session_start accepts includeSeed).
const MCP_SYSTEM_OPTIONS = Object.freeze({ includeLedger: true, includeGuide: true });

export function startMcpStdioServer(options = {}, flags = new Map()) {
  const opts = mcpOptions(flags, options);
  const { agent, dataDir, authorityDir, deviceDir, maxChars, canvasFilename, sharedSourcesDb, ledgerMode } = opts;
  const mem = opts.remoteUrl
    ? new RemoteSelfMemClient({ baseUrl: opts.remoteUrl, token: opts.remoteToken })
    : new SelfMem({
        dataDir, authorityDir, deviceDir, defaultBotId: agent, maxSelfChars: maxChars,
        canvasFilename, sharedSourcesDb, ledgerMode,
      });
  const bind = (allowSelfPatch) => createSelfMemToolkit(mem, {
    agentId: agent, toolSurface: opts.toolSurface, allowSelfPatch, allowCrossLedgerWrite: opts.allowCrossLedgerWrite,
  });
  let toolkit = bind(opts.allowSelfPatch);
  let pendingRemoteProfile = Boolean(opts.remoteUrl);
  // Keep role-specific text out of the shared store and its per-session snapshot.
  const systemBlock = async (args) => {
    const snap = await mem.getSystemBlock(args);
    if (!args.includeGuide) return snap;
    const guide = describeMemoryTools(toolkit.declarations, mem.canvasFilename, agent);
    return { ...snap, text: [guide, snap.text].filter(Boolean).join('\n\n') };
  };
  let useContentLength = null;

  function send(msg) {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function handleRequest(req) {
    if (!req || typeof req !== 'object' || req.id === undefined || req.id === null) return;
    const { id, method, params = {} } = req;

    try {
      if (pendingRemoteProfile) {
        const { capabilities } = await mem.health({ includeCapabilities: true });
        if (capabilities?.allowSelfPatch === false) toolkit = bind(false);
        pendingRemoteProfile = false;
      }
      switch (method) {
        case 'initialize': {
          const snap = await systemBlock({
            sessionId: `mcp-${opts.agent}`,
            agentId: opts.agent,
            ...MCP_SYSTEM_OPTIONS,
            ledgerAgentId: opts.agent,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: params.protocolVersion || '2024-11-05',
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: 'cortico-self-mem', version: SERVER_VERSION },
              instructions: snap.text,
            },
          });
          return;
        }
        case 'session_start': {
          const agentId = params.agentId || opts.agent;
          const snap = await systemBlock({
            sessionId: params.sessionId || `mcp-${agentId}`,
            sourceSessionId: params.sourceSessionId ?? params.sessionId ?? null,
            channel: params.channel || null,
            agentId,
            forceRefresh: params.forceRefresh !== false,
            includeSeed: params.includeSeed === true,
            includeGuide: params.includeGuide === undefined ? MCP_SYSTEM_OPTIONS.includeGuide : Boolean(params.includeGuide),
            includeLedger: params.includeLedger === undefined ? MCP_SYSTEM_OPTIONS.includeLedger : Boolean(params.includeLedger),
            ledgerAgentId: params.ledgerAgentId || agentId,
          });
          send({ jsonrpc: '2.0', id, result: snap });
          return;
        }
        case 'ping':
          send({ jsonrpc: '2.0', id, result: {} });
          return;
        case 'tools/list':
          send({
            jsonrpc: '2.0',
            id,
            result: {
              tools: toolkit.declarations.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.parameters,
              })),
            },
          });
          return;
        case 'tools/call': {
          try {
            // Compatibility aliases belong to the library API. MCP exposes the
            // selected declarations exactly, including an explicitly read-only mount.
            if (!toolkit.declarations.some(({ name }) => name === params.name)) {
              throw Object.assign(new Error('Tool is not mounted'), { code: 'UNKNOWN_TOOL' });
            }
            const output = await toolkit.call(params.name, params.arguments || {});
            send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output, null, 2) }], isError: false } });
          } catch (toolErr) {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({
                  error: toolErr.code || 'TOOL_ERROR', message: toolErr.message, currentRevision: toolErr.currentRevision,
                }, null, 2) }],
                isError: true,
              },
            });
          }
          return;
        }
        case 'resources/list':
          send({
            jsonrpc: '2.0',
            id,
            result: {
              resources: [{
                uri: 'selfmem://self/canvas',
                name: `Declarative Memory Canvas (${mem.canvasFilename || 'SELF.md'})`,
                description: 'Shared memory canvas and recent excerpts',
                mimeType: 'text/markdown',
              }],
            },
          });
          return;
        case 'resources/read': {
          const snap = await systemBlock({
            agentId: opts.agent,
            forceRefresh: true,
            ...MCP_SYSTEM_OPTIONS,
            ledgerAgentId: opts.agent,
          });
          send({ jsonrpc: '2.0', id, result: { contents: [{ uri: params.uri || 'selfmem://self/canvas', mimeType: 'text/markdown', text: snap.text }] } });
          return;
        }
        case 'prompts/list':
          send({ jsonrpc: '2.0', id, result: { prompts: [{ name: 'self-mem', description: 'Memory canvas, selected tools, ledger and recent excerpts' }] } });
          return;
        case 'prompts/get': {
          const snap = await systemBlock({
            agentId: opts.agent,
            forceRefresh: true,
            ...MCP_SYSTEM_OPTIONS,
            ledgerAgentId: opts.agent,
          });
          send({ jsonrpc: '2.0', id, result: { description: 'Declarative Memory Canvas', messages: [{ role: 'user', content: { type: 'text', text: snap.text } }] } });
          return;
        }
        default:
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || 'Internal error' } });
    }
  }

  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();
  const enqueue = (parsed) => { queue = queue.then(() => handleRequest(parsed)).catch(() => {}); };

  function drainBuffer() {
    while (buf.length > 0) {
      if (useContentLength === null) {
        const preview = buf.toString('utf8', 0, Math.min(buf.length, 32)).trimStart();
        if (!preview) return;
        useContentLength = /^content-length:/i.test(preview);
      }
      if (useContentLength) {
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const m = buf.toString('utf8', 0, headerEnd).match(/content-length:\s*(\d+)/i);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const total = headerEnd + 4 + Number(m[1]);
        if (buf.length < total) return;
        const body = buf.toString('utf8', headerEnd + 4, total);
        buf = buf.subarray(total);
        try { enqueue(JSON.parse(body)); } catch {}
      } else {
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.toString('utf8', 0, nl).trim();
        buf = buf.subarray(nl + 1);
        if (!line) continue;
        try { enqueue(JSON.parse(line)); } catch {}
      }
    }
  }

  process.stdin.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); drainBuffer(); });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await queue.catch(() => {});
    if (typeof mem.close === 'function') await mem.close();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { mem, get toolkit() { return toolkit; } };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isMain) startMcpStdioServer({}, parseFlags(process.argv.slice(2)).flags);
