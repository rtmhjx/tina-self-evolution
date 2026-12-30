/** Authenticated local inbox. Transport acknowledgement and assessment are distinct. */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isBearerAuthorized } from 'cortico-self-mem/http';
import { buildCallbackId, TASK_ID_RE } from 'cortico-world-peer-stream';
import { HOST } from './config.mjs';
import { deliveryReview } from './review.mjs';

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function receive(req, roots) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Includes the initial task, a correction and a possibly escaped UTF-8 summary.
    if (size > 1024 * 1024) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const { id, text, report } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof id !== 'string' || !/^peer-worker-[A-Za-z0-9._-]{1,220}$/.test(id)
    || typeof text !== 'string' || !text.trim()) throw new Error('Invalid peer report');
  if (report !== undefined) {
    if (!report || !roots.has(report.worker) || typeof report.summary !== 'string'
      || !report.summary.trim() || report.summary.length > 16_000
      || typeof report.taskId !== 'string' || !TASK_ID_RE.test(report.taskId)
      || !['progress', 'need_decision', 'done', 'blocked', 'failed'].includes(report.status)
      || !Array.isArray(report.artifacts) || !report.artifacts.every(a => typeof a === 'string')
      || ![report.assignmentRev, report.epoch, report.hop, report.reportSeq].every(n => Number.isSafeInteger(n) && n > 0)
      || id !== buildCallbackId({
        workerTag: report.worker, taskId: report.taskId, epoch: report.epoch, seq: report.reportSeq,
      })) throw new Error('Invalid report metadata');
  }
  // The sender can retry with a new transmission timestamp. Payload changes
  // under the same ID do not describe the same report.
  const signature = createHash('sha256').update(JSON.stringify([text, report])).digest('hex');
  return { id, text, report, signature };
}

function message({ id, report, text }) {
  if (!report) return { text };
  const { taskId, worker, assignmentRev, hop, epoch, reportSeq, status, goal, correction } = report;
  return {
    // The readable text can be truncated or localized. Only the validated
    // envelope in the journal supplies machine-readable evidence.
    meta: { taskId, worker, assignmentRev, hop, epoch, reportSeq, status, reportId: id, report },
    text: [
      `[review reportId=${id} taskId=${taskId}]`,
      goal && 'Original goal: ' + goal,
      correction && 'Latest instruction: ' + correction,
      text,
    ].filter(Boolean).join('\n'),
  };
}

/** A failed event append remains retryable. Concurrent retries share one append.
 * No summary, goal or assessment is copied into the board or the CLI event log. */
export function flagship({ port, callbackToken, peerToken, workerRoots }) {
  const roots = new Map(Object.entries(workerRoots));
  // Each run owns a fresh Core event store. Keep a small index of cursors
  // for its full lifetime. No cache eviction can turn a retry into a new event.
  const reports = new Map();
  const pending = new Map();
  let server;
  let host;
  const reader = () => host.storeAsync ?? host.store;

  async function lookup(id) {
    const entry = reports.get(id) ?? await pending.get(id)?.promise;
    if (!entry) return;
    const event = await reader().get(entry.server_seq);
    if (event?.senderKey !== id || event.type !== 'peer.report' || event.source !== 'swarm-inbox') return;
    const report = event.meta?.report;
    const acceptance = entry.assessed ? (await reader().get(entry.assessed))?.meta?.acceptance : undefined;
    return { id, report, server_seq: entry.server_seq, acceptance };
  }

  /** Concurrent verdicts share the first successful append. An I/O error
   * leaves the assessment pending and permits a fresh attempt. */
  async function assess(id, taskId, decision) {
    const entry = reports.get(id);
    if (!entry.assessed && !entry.writing) {
      entry.writing = host.pushEvent({
        source: 'swarm-inbox', type: 'peer.assessment', origin: 'internal', senderKey: id,
        ts: new Date().toISOString(), text: `[assessment taskId=${taskId} outcome=${decision.outcome}]`,
        meta: { reportId: id, taskId, acceptance: decision },
      }, { deliver: false }).then(event => { entry.assessed = event.cursor; })
        .finally(() => { delete entry.writing; });
    }
    await entry.writing;
    return (await lookup(id))?.acceptance;
  }
  const review = deliveryReview({ lookup, assess, roots });

  async function publish(packet) {
    const { id, report, signature } = packet;
    const event = await host.pushEvent({
      source: 'swarm-inbox', type: 'peer.report', origin: 'external',
      ts: new Date().toISOString(), senderKey: id, ...message(packet),
    }, report?.status === 'progress' ? { deliver: false } : { trigger: 'flush' });
    const receipt = { server_seq: event.cursor, signature };
    reports.set(id, receipt);
    return receipt;
  }

  return {
    id: 'swarm-inbox', tools: () => [review], envPromptVars: () => null,
    async start(worldHost) {
      host = worldHost;
      server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, async (req, res) => {
        const callback = req.method === 'POST' && req.url === '/v1/messages';
        if (!isBearerAuthorized(req.headers.authorization, callback ? callbackToken : peerToken)) {
          return reply(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        }
        if (req.method === 'GET' && req.url === '/v1/status') {
          return reply(res, 200, { ok: true, reportsReceived: reports.size });
        }
        if (req.method === 'GET' && req.url.startsWith('/v1/result/')) {
          try {
            const result = await lookup(req.url.slice('/v1/result/'.length));
            return result ? reply(res, 200, result) : reply(res, 404, { ok: false, error: 'MISSING_REPORT' });
          } catch { return reply(res, 503, { ok: false, error: 'READ_FAILED' }); }
        }
        if (!callback) return reply(res, 404, { ok: false });
        try {
          const packet = await receive(req, roots);
          const { id, signature } = packet;
          const prior = reports.get(id) ?? pending.get(id);
          if (prior && prior.signature !== signature) return reply(res, 409, { ok: false, error: 'REPORT_CHANGED' });
          if (!prior) {
            const promise = publish(packet).finally(() => pending.delete(id));
            pending.set(id, { promise, signature });
          }
          const receipt = reports.get(id) ?? await pending.get(id).promise;
          reply(res, 200, { ok: true, id, server_seq: receipt.server_seq });
        } catch {
          reply(res, 400, { ok: false, error: 'REPORT_NOT_ACCEPTED' });
        }
      });
      server.listen(port, HOST);
      await once(server, 'listening');
      return server.address().port;
    },
    async stop() {
      if (!server?.listening) return;
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
      await Promise.allSettled([...pending.values()].map(p => p.promise));
      await Promise.allSettled([...reports.values()].flatMap(r => r.writing ? [r.writing] : []));
      reports.clear();
      host = undefined;
    },
  };
}
