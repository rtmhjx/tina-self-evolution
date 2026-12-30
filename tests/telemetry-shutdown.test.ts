import { describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { services } from '../core/update-settings.ts';
import { Telemetry } from '../core/telemetry.ts';

describe('telemetry shutdown', () => {
  it.each(['new', 'in-flight'] as const)('aborts a stalled %s request at the shutdown deadline and preserves its counts', async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-telemetry-shutdown-'));
    let stalled = mode === 'in-flight';
    const server = createServer((req, res) => {
      req.resume();
      if (!stalled) res.writeHead(204).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const target = services({ TINA_TELEMETRY_ORIGIN: `http://127.0.0.1:${port}` }).telemetry!;
      const stats = new Telemetry({ dir, target });
      if (!stalled) {
        stats.setEnabled(true);
        await stats.send();
        stalled = true;
      }
      const received = once(server, 'request');
      if (mode === 'in-flight') stats.setEnabled(true);
      stats.tool(true);
      if (mode === 'in-flight') await received;
      const stopped = stats.stop();
      const [, response] = await received;
      const disconnected = once(response, 'close');
      await vi.runOnlyPendingTimersAsync();
      await stopped;
      await disconnected;
      const saved = JSON.parse(readFileSync(join(dir, target.key + '.json'), 'utf8'));
      expect(saved.days[0]).toMatchObject({ sessions: 1, toolCalls: 1, toolFailures: 1 });
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 5000);
});
