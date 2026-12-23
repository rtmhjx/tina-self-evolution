import { createServer } from 'node:http';
import { once } from 'node:events';
import { isBearerAuthorized } from 'cortico-self-mem/http';
import { HOST } from './config.mjs';

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function receive(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const { id, text } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof id !== 'string' || !/^peer-worker-[A-Za-z0-9._-]{1,220}$/.test(id)
    || typeof text !== 'string' || !text.trim()) throw new Error('Invalid peer report');
  return { id, text };
}

/** Confirm a worker only after the flagship Core has accepted its message. Results stay in memory. */
export function flagship({ port, callbackToken, peerToken }) {
  const reports = new Map();
  let received = 0;
  let server;
  return {
    id: 'swarm-inbox',
    tools: () => [],
    envPromptVars: () => null,
    async start(host) {
      server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, async (req, res) => {
        const callback = req.method === 'POST' && req.url === '/v1/messages';
        if (!isBearerAuthorized(req.headers.authorization, callback ? callbackToken : peerToken)) {
          return reply(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        }
        if (req.method === 'GET' && req.url === '/v1/status') {
          return reply(res, 200, { ok: true, reportsReceived: received });
        }
        if (req.method === 'GET' && req.url.startsWith('/v1/result/')) {
          const result = reports.get(req.url.slice('/v1/result/'.length));
          return result ? reply(res, 200, result) : reply(res, 404, { ok: false, error: 'MISSING_REPORT' });
        }
        if (!callback) return reply(res, 404, { ok: false });
        try {
          const { id, text } = await receive(req);
          if (!reports.has(id)) {
            const event = await host.pushEvent({
              source: 'swarm-inbox', type: 'peer.report', origin: 'external',
              ts: new Date().toISOString(), senderKey: id, text,
            }, { trigger: 'flush' });
            // Peer Stream 3.5.3 sends the task header and fence on the first two lines.
            reports.set(id, { id, summary: text.split('\n').slice(2).join('\n'), server_seq: event.cursor });
            ++received;
            if (reports.size > 256) reports.delete(reports.keys().next().value);
          }
          reply(res, 200, { ok: true, id, server_seq: reports.get(id).server_seq });
        } catch {
          reply(res, 400, { ok: false, error: 'REPORT_NOT_ACCEPTED' });
        }
      });
      server.listen(port, HOST);
      await once(server, 'listening');
    },
    async stop() {
      if (!server?.listening) return;
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
      reports.clear();
    },
  };
}
