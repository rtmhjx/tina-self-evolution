import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telemetry } from '../core/telemetry.ts';
import { services } from '../core/update-settings.ts';
import { DAILY_LIMIT, decodeReport, emptyDay, utcDay, type Report } from '../core/usage-protocol.ts';

const target = services({ TINA_TELEMETRY_ORIGIN: 'http://127.0.0.1:8790' }).telemetry!;
const now = Date.UTC(2026, 1, 28);
let dir: string;
let file: string;
let stats: Telemetry;
let sent: Report[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tina-usage-'));
  file = join(dir, target.key + '.json');
  sent = [];
  stats = new Telemetry({
    dir, target, now: () => now,
    fetchImpl: async (_url, request) => {
      sent.push(JSON.parse(String(request?.body)));
      return new Response(null, { status: 204 });
    },
  });
});
afterEach(() => {
  stats.setEnabled(false);
  rmSync(dir, { recursive: true, force: true });
});

describe('fixed daily usage counters', () => {
  it('collects nothing before consent, discards the cache on withdrawal and starts fresh on renewal', async () => {
    stats.tool(true);
    stats.count('runtimeErrors');
    await stats.stop();
    expect(readdirSync(dir)).toEqual([]);
    expect(sent).toEqual([]);
    stats.setEnabled(true);
    await stats.send();
    expect(sent[0]!.days).toEqual([{ ...emptyDay(utcDay(now)), sessions: 1 }]);
    stats.tool(true);
    stats.setEnabled(false);
    expect(existsSync(file)).toBe(false);
    await stats.stop();
    expect(sent).toHaveLength(1);
    stats.setEnabled(true);
    await stats.send();
    expect(sent[1]!.installId).not.toBe(sent[0]!.installId);
    expect(sent[1]!.days).toEqual(sent[0]!.days);
  });

  it('sums only token counts, outcomes and tool status even with a full local usage record', async () => {
    const usage = {
      model: 'private-model', label: 'sensitive', sessionId: 'session', endpoint: 'https://private.example',
      requestId: 'private-id', promptTokens: 11, completionTokens: 5, cacheHitTokens: 7,
      attempt: { error: 'raw error', origin: { instance: 'private' } },
    };
    stats.setEnabled(true);
    stats.usage({ ...usage, outcome: 'failed' });
    stats.usage(usage);
    stats.usage({ promptTokens: -9, completionTokens: NaN, cacheHitTokens: 0.8 });
    stats.tool(true);
    stats.tool(false);
    stats.count('runtimeErrors');
    await stats.stop();
    const report = {
      installId: sent[0]!.installId,
      days: [{
        date: utcDay(now), sessions: 1, usageRecords: 3, tokensIn: 22, tokensOut: 10, tokensCached: 14,
        failedRecords: 1, toolCalls: 2, toolFailures: 1, runtimeErrors: 1,
      }],
    };
    expect(sent.at(-1)).toEqual(report);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(report);
    expect(decodeReport(report)).toEqual(report);
  });

  it('never imports legacy files or forwards free text hidden in a retry cache', async () => {
    const id = randomUUID();
    const legacy = { installId: id, queue: [{ type: 'crash', message: 'legacy-error' }] };
    writeFileSync(join(dir, 'telemetry-id'), id);
    writeFileSync(join(dir, 'telemetry.json'), JSON.stringify(legacy));
    writeFileSync(file, JSON.stringify({ installId: id, days: [{ ...emptyDay(utcDay(now)), label: 'secret' }] }));
    stats.setEnabled(true);
    await stats.send();
    expect(sent[0]!.installId).not.toBe(id);
    expect(sent[0]!.days).toEqual([{ ...emptyDay(utcDay(now)), sessions: 1 }]);
    expect(JSON.parse(readFileSync(join(dir, 'telemetry.json'), 'utf8'))).toEqual(legacy);
  });

  it('drops expired or implausible dates and bounds every daily total', async () => {
    const date = utcDay(now);
    const days = ['2026-01-01', '2026-02-29', '2026-03-01', date].map(emptyDay);
    days.at(-1)!.tokensIn = DAILY_LIMIT - 1;
    writeFileSync(file, JSON.stringify({ installId: randomUUID(), days }));
    stats.setEnabled(true);
    stats.usage({ promptTokens: 10, completionTokens: 0, cacheHitTokens: 0 });
    await stats.stop();
    expect(sent.at(-1)!.days).toEqual([{ ...emptyDay(date), sessions: 1, usageRecords: 1, tokensIn: DAILY_LIMIT }]);
  });

  it('aborts a revoked request and isolates the reply even after immediate re-enrolment', async () => {
    let complete!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { complete = resolve; });
    const signals: AbortSignal[] = [];
    const client = new Telemetry({
      dir, target, fetchImpl: async (_url, init) => {
        signals.push(init!.signal!);
        return signals.length === 1 ? response : new Response(null, { status: 204 });
      },
    });
    client.setEnabled(true);
    const first = client.send();
    client.setEnabled(false);
    expect(signals[0]!.aborted).toBe(true);
    client.setEnabled(true);
    await client.send();
    complete(new Response(null, { status: 503 }));
    await first;
    await client.stop();
    expect(signals).toHaveLength(2);
  });
});
