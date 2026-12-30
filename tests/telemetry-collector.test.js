import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import product from '../app/product.cjs';
import { Telemetry } from '../core/telemetry.ts';
import { services, telemetryTarget, watchService } from '../core/update-settings.ts';
import { COUNTERS, emptyDay, utcDay } from '../core/usage-protocol.ts';
import { createCollector } from '../telemetry-server/server.mjs';
import { PRODUCTS } from '../telemetry-server/stats.mjs';

let dir, origin, now, token;
let servers;
async function listen(server) {
  servers.add(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  servers.delete(server);
}

beforeEach(async () => {
  servers = new Set();
  dir = mkdtempSync(join(tmpdir(), 'tina-collector-'));
  now = Date.UTC(2026, 4, 15);
  token = randomUUID();
  origin = await listen(createCollector({ file: join(dir, 'usage.sqlite'), token, now: () => now }));
});
afterEach(async () => {
  for (const server of servers) await close(server);
  rmSync(dir, { recursive: true, force: true });
});

const v3 = (slug) => '/v3/' + slug;
const versions = ['/v2', ...product.products.map(v3)];
const post = (report, path = v3(product.slug)) => fetch(origin + path + '/report', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report),
});
const summary = async (path = v3(product.slug)) => {
  const res = await fetch(origin + path + '/stats', { headers: { authorization: 'Bearer ' + token } });
  expect(res.status).toBe(200);
  return res.json();
};

describe('usage collector', () => {
  it('deduplicates lost replies and late retries across restarts and UTC day boundaries', async () => {
    const target = services({ TINA_TELEMETRY_ORIGIN: origin }).telemetry;
    const reports = [];
    const client = () => new Telemetry({
      dir, target, now: () => now,
      fetchImpl: async (url, init) => {
        reports.push(JSON.parse(init.body));
        const res = await fetch(url, init);
        expect(res.status).toBe(204);
        if (reports.length === 2) throw new Error('lost reply');
        return res;
      },
    });
    const first = client();
    first.setEnabled(true);
    await first.send();
    first.usage({ promptTokens: 120, cacheHitTokens: 65, completionTokens: 50 });
    first.tool(true);
    await first.stop();
    now += 86_400_000;
    const next = client();
    next.setEnabled(true);
    await next.send();
    next.count('runtimeErrors');
    next.tool(false);
    await next.stop();
    expect(reports[2].days).toHaveLength(2);
    expect(reports[0].installId).toBe(reports[2].installId);
    expect((await post(reports[0])).status).toBe(204);
    const report = await summary();
    expect(report.totals).toEqual({
      installs: 1, sessions: 2, usageRecords: 1, tokensIn: 120, tokensCached: 65, tokensOut: 50,
      failedRecords: 0, toolCalls: 2, toolFailures: 1, runtimeErrors: 1,
    });
    expect(report.days).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain(reports[0].installId);
    expect(readFileSync(join(dir, 'usage.sqlite-wal')).includes(reports[0].installId)).toBe(false);
    const second = { ...reports[0], installId: randomUUID() };
    expect((await post(second)).status).toBe(204);
    expect((await summary()).totals.installs).toBe(2);
    now += 29 * 86_400_000;
    expect((await summary()).totals).toMatchObject({ installs: 1, sessions: 1, tokensIn: 0 });
    now += 86_400_000;
    expect((await summary()).days).toEqual([]);
  });

  it.each(versions)('rejects non-counter fields, invalid dates and oversized or mixed batches on %s', async (path) => {
    const valid = { ...emptyDay(utcDay(now)), sessions: 1 };
    const id = randomUUID();
    const batch = { installId: id, days: [valid] };
    for (const report of [
      { ...batch, source: 'text' }, { ...batch, installId: 'legacy' }, { ...batch, product: product.slug },
      { ...batch, days: [] }, { ...batch, days: [valid, valid] },
      { ...batch, days: [{ ...valid, date: '2026-02-30' }] },
      { ...batch, days: [{ ...valid, date: '2026-05-16' }] },
      { ...batch, days: [{ ...valid, date: '2026-04-01' }] },
      { ...batch, days: [{ ...valid, toolFailures: 1 }] },
      { ...batch, days: [{ ...valid, tokensIn: -1 }] },
      { ...batch, days: [{ ...valid, tokensOut: '5' }] },
      { ...batch, days: [valid, { ...valid, date: '2026-05-14', error: 'text' }] },
    ]) expect((await post(report, path)).status).toBe(400);
    expect((await post('x'.repeat(40_000), path)).status).toBe(413);
    expect((await summary(path)).days).toEqual([]);
  });

  it('keeps the summary closed without an operator token and rejects unrelated bearer values', async () => {
    const empty = await listen(createCollector({ file: ':memory:' }));
    for (const path of versions) {
      const read = (base, secret) => fetch(base + path + '/stats', { headers: { authorization: 'Bearer ' + secret } });
      expect((await read(empty, token)).status).toBe(401);
      expect((await read(origin, 'invalid')).status).toBe(401);
      expect((await fetch(origin + path + '/stats')).status).toBe(401);
      expect((await summary(path)).totals.installs).toBe(0);
    }
  });

  it('never follows a redirected report to another receiver', async () => {
    const proxy = await listen(createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: origin + v3(product.slug) + '/report' }).end();
    }));
    const target = services({ TINA_TELEMETRY_ORIGIN: proxy }).telemetry;
    const client = new Telemetry({ dir, target, now: () => now });
    client.setEnabled(true);
    await client.stop();
    expect((await summary()).totals.installs).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, target.key + '.json'))).days[0].sessions).toBe(1);
  });
});

function seedV2(file, installId, days) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE usage_daily_v2 (
        digest BLOB NOT NULL, date TEXT NOT NULL,
        ${COUNTERS.map((key) => `${key} INTEGER NOT NULL`).join(', ')},
        PRIMARY KEY (digest, date)
      ) WITHOUT ROWID;
      CREATE INDEX usage_v2_by_date ON usage_daily_v2 (date);
    `);
    const insert = db.prepare(`INSERT INTO usage_daily_v2 VALUES (?, ?, ${COUNTERS.map(() => '?').join(', ')})`);
    const digest = createHash('sha256').update(installId).digest();
    for (const day of days) insert.run(digest, day.date, ...COUNTERS.map((key) => day[key]));
  } finally { db.close(); }
}

describe('one collector shared by the desktop products', () => {
  const original = 'tina-self-evolution';
  const learning = 'tina-learning';
  const personal = 'tina-personal';

  it('shares one fixed route list with the desktop and rejects free labels, queries and wrong methods', async () => {
    expect([...PRODUCTS].sort()).toEqual([...product.products].sort());
    expect(telemetryTarget(origin, 'custom')).toBeUndefined();
    expect(services({ TINA_TELEMETRY_ORIGIN: origin, TINA_PRODUCT: 'custom' }).telemetry)
      .toEqual(telemetryTarget(origin, product.slug));
    const batch = { installId: randomUUID(), days: [emptyDay(utcDay(now))] };
    for (const path of [
      '/v1/report', '/v1/uninstall', '/v3/report', '/v3/custom/report', '/v3//report',
      '/v2/report?product=tina-personal', '/v3/tina-learning/report?source=test', '/v3/tina-learning/report/',
      '/v3/tina-learning/stats', '/v3/tina%2dlearning/report',
    ]) {
      const response = await fetch(origin + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch),
      });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('');
    }
    for (const path of ['/v3/stats', '/v3/custom/stats', '/v2/stats?product=tina-learning', '/v3/tina-personal/report']) {
      const res = await fetch(origin + path, { headers: { authorization: 'Bearer ' + token } });
      expect(res.status).toBe(404);
    }
    for (const path of versions) expect((await summary(path)).days).toEqual([]);
  });

  it('keeps consent, caches and revocation separate even with one shared directory and a v2 grant', async () => {
    const oldKey = 'usage_' + createHash('sha256').update(origin).digest('hex').slice(0, 32);
    const config = { companion: { [oldKey]: true } };
    const clientFor = (slug) => {
      const target = telemetryTarget(origin, slug);
      const client = new Telemetry({ dir, target, now: () => now });
      watchService(config, target, (on) => client.setEnabled(on));
      return { client, key: target.key, cache: join(dir, target.key + '.json') };
    };
    const base = clientFor(original);
    const study = clientFor(learning);
    const life = clientFor(personal);
    const clients = [base, study, life];
    try {
      expect(base.key).toBe(oldKey);
      await base.client.send();
      expect((await summary('/v2')).totals.installs).toBe(1);
      for (const [entry, slug] of [[study, learning], [life, personal]]) {
        expect(config.companion[entry.key]).toBe(false);
        expect(existsSync(entry.cache)).toBe(false);
        expect((await summary(v3(slug))).days).toEqual([]);
        config.companion[entry.key] = true;
        await entry.client.send();
        expect((await summary(v3(slug))).totals.sessions).toBe(1);
      }
      const ids = clients.map(({ cache }) => JSON.parse(readFileSync(cache)).installId);
      expect(new Set(ids).size).toBe(clients.length);
      config.companion[study.key] = false;
      expect(existsSync(study.cache)).toBe(false);
      for (const { client } of clients) {
        client.count('runtimeErrors');
        await client.send();
      }
      expect((await summary(v3(learning))).totals.runtimeErrors).toBe(0);
      expect((await summary(v3(original))).totals.runtimeErrors).toBe(1);
      expect((await summary(v3(personal))).totals.runtimeErrors).toBe(1);
      expect(JSON.parse(readFileSync(base.cache)).installId).toBe(ids[0]);
      expect(JSON.parse(readFileSync(life.cache)).installId).toBe(ids[2]);
    } finally {
      for (const { client } of clients) await client.stop();
    }
  });

  it('merges v2 data and retries only into the original product and stores distinct digests per product', async () => {
    const file = join(dir, 'usage-v2.sqlite');
    const installId = randomUUID();
    const day = emptyDay(utcDay(now));
    const batch = (tokensIn, sessions = 1) => ({ installId, days: [{ ...day, tokensIn, sessions }] });
    seedV2(file, installId, [batch(123, 2).days[0], emptyDay(utcDay(now - 30 * 86_400_000))]);
    const launch = () => createCollector({ file, token, now: () => now });
    const initial = launch();
    origin = await listen(initial);
    expect((await summary('/v2')).days).toEqual([{ ...day, installs: 1, sessions: 2, tokensIn: 123 }]);
    expect((await summary(v3(learning))).days).toEqual([]);
    expect((await summary(v3(personal))).days).toEqual([]);
    for (const [path, report] of [
      ['/v2', batch(118, 3)], [v3(original), batch(156)], [v3(personal), batch(37)],
      [v3(learning), batch(20)], [v3(learning), batch(20)], [v3(learning), batch(10, 4)],
    ]) expect((await post(report, path)).status).toBe(204);
    await close(initial);
    // A previous collector can recreate v2 after a downgrade. Merge per counter on the next upgrade.
    seedV2(file, installId, [batch(75, 5).days[0]]);
    const upgraded = launch();
    origin = await listen(upgraded);
    expect(await summary('/v2')).toEqual(await summary(v3(original)));
    expect((await summary('/v2')).totals).toMatchObject({ installs: 1, sessions: 5, tokensIn: 156 });
    expect((await summary(v3(learning))).totals).toMatchObject({ installs: 1, sessions: 4, tokensIn: 20 });
    expect((await summary(v3(personal))).totals).toMatchObject({ installs: 1, sessions: 1, tokensIn: 37 });
    await close(upgraded);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare('SELECT product, hex(digest) AS digest FROM usage_daily_v3').all();
      expect(rows.map((row) => row.product).sort()).toEqual([...product.products].sort());
      expect(new Set(rows.map((row) => row.digest)).size).toBe(rows.length);
      expect(readFileSync(file).includes(installId)).toBe(false);
    } finally { db.close(); }
    now += 30 * 86_400_000;
    origin = await listen(launch());
    for (const path of versions) expect((await summary(path)).days).toEqual([]);
  });

  it('reports only dates in the current window when the receiver clock moves back', async () => {
    const date = utcDay(now);
    const batch = { installId: randomUUID(), days: [{ ...emptyDay(date), sessions: 1 }] };
    expect((await post(batch, v3(personal))).status).toBe(204);
    now -= 86_400_000;
    expect((await summary(v3(personal))).totals.installs).toBe(0);
    expect((await summary(v3(personal))).days).toEqual([]);
    now += 86_400_000;
    expect((await summary(v3(personal))).totals).toMatchObject({ sessions: 1, installs: 1 });
  });

  it('leaves v2 intact when the import transaction cannot finish', () => {
    const file = join(dir, 'partial.sqlite');
    seedV2(file, randomUUID(), [emptyDay(utcDay(now))]);
    const db = new DatabaseSync(file);
    try {
      db.exec('ALTER TABLE usage_daily_v2 DROP COLUMN tokensOut');
      expect(() => createCollector({ file })).toThrow();
      expect(db.prepare('SELECT count(*) AS n FROM usage_daily_v2').get().n).toBe(1);
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'usage_daily_v3'").get()).toBeUndefined();
    } finally { db.close(); }
  });
});
