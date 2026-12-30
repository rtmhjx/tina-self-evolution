/** Single-process collector for the opt-in counters in core/usage-protocol.ts. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { currentDate, decodeReport } from '../core/usage-protocol.ts';
import { LEGACY_PRODUCT, openStats, PRODUCTS } from './stats.mjs';

const BODY_LIMIT = 32 * 1024;
const digest = (text) => createHash('sha256').update(text).digest();

// Only exact method and path pairs select a product. Queries and unknown products have no route.
const routes = new Map();
for (const [prefix, slug] of [['/v2', LEGACY_PRODUCT], ...PRODUCTS.map((slug) => [`/v3/${slug}`, slug])]) {
  routes.set(`POST ${prefix}/report`, slug);
  routes.set(`GET ${prefix}/stats`, slug);
}

async function readReport(req, now) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > BODY_LIMIT) return 413;
    chunks.push(chunk);
  }
  try {
    const report = decodeReport(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    return report?.days.every((day) => currentDate(day.date, now)) ? report : 400;
  } catch { return 400; }
}

export function createCollector({ file, token = '', now = Date.now }) {
  const stats = openStats(file, now());
  const expected = token ? digest(`Bearer ${token}`) : null;
  // Only the direct peer is trusted. A reverse proxy should impose its own per-client limit.
  const peers = new Map();
  const reset = setInterval(() => peers.clear(), 60_000).unref();
  const cleanup = setInterval(() => {
    try { stats.prune(now()); } catch { /* The next summary also prunes expired rows. */ }
  }, 60 * 60_000).unref();

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    function reply(status, body) {
      if (!req.complete) {
        res.setHeader('connection', 'close');
        req.resume();
      }
      res.writeHead(status, body ? { 'content-type': 'application/json' } : {});
      res.end(body);
    }
    try {
      const peer = req.socket.remoteAddress;
      const requests = peers.get(peer) ?? 0;
      if (requests >= 600 || (!requests && peers.size >= 10_000)) return reply(429);
      peers.set(peer, requests + 1);
      const product = routes.get(`${req.method} ${req.url}`);
      if (!product) return reply(404);
      if (req.method === 'GET') {
        if (!expected || !timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) return reply(401);
        return reply(200, JSON.stringify(stats.summary(product, now())));
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
      if (Number(req.headers['content-length']) > BODY_LIMIT) return reply(413);
      const report = await readReport(req, now());
      if (typeof report === 'number') return reply(report);
      stats.record(product, report);
      reply(204);
    } catch { reply(503); }
  });
  server.once('close', () => {
    clearInterval(reset);
    clearInterval(cleanup);
    stats.close();
  });
  return server;
}

if (import.meta.main) {
  const { DB_FILE = 'usage-v2.sqlite', STATS_TOKEN, HOST = '127.0.0.1', PORT = '8790' } = process.env;
  createCollector({ file: DB_FILE, token: STATS_TOKEN }).listen(Number(PORT), HOST);
}
