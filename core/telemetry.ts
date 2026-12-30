/** Aggregate only after consent. The collector and the retry cache accept the same fixed counters. */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeState } from 'cortico-world-desktop-pet/state-file.ts';
import type { TelemetryTarget } from './update-settings.ts';
import {
  currentDate, DAILY_LIMIT, decodeReport, emptyDay, utcDay, type Counter, type Day, type Report,
} from './usage-protocol.ts';

const SEND_MS = 30 * 60_000;
const CHECKPOINT_MS = 60_000;
const SEND_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 1500;

interface Usage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  outcome?: 'failed' | 'discarded';
}

interface Options {
  dir: string;
  target: TelemetryTarget;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function add(day: Day, key: Counter, value = 1): void {
  if (Number.isSafeInteger(value) && value > 0) day[key] = Math.min(DAILY_LIMIT, day[key] + value);
}

export class Telemetry {
  private readonly file: string;
  private readonly url: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private state: Report | null = null;
  private timers: NodeJS.Timeout[] = [];
  private flight?: { stop: AbortController; promise: Promise<void> };
  private dirty = false;
  private saved = false;

  constructor({ dir, target, now = Date.now, fetchImpl = fetch }: Options) {
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.url = target.origin + target.reportPath;
    this.file = join(dir, target.key + '.json');
  }

  setEnabled(on: boolean): void {
    if (!on) {
      this.clear();
      this.state = null;
      this.flight?.stop.abort();
      this.flight = undefined;
      this.dirty = false;
      // The previous installer and queues are never used as a source of data.
      for (const path of [this.file, this.file + '.tmp']) {
        try { rmSync(path, { force: true }); } catch { /* read-only data stays local while off */ }
      }
      return;
    }
    if (this.state) return;
    try {
      this.state = decodeReport(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch { /* Missing or damaged cache. Start with a fresh, random installation id. */ }
    this.state ??= { installId: randomUUID(), days: [] };
    this.count('sessions');
    this.persist();
    this.timers = [
      setInterval(() => this.persist(), CHECKPOINT_MS),
      setInterval(() => void this.send(), SEND_MS),
    ];
    for (const timer of this.timers) timer.unref();
    void this.send();
  }

  private clear(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  private day(): Day | undefined {
    const state = this.state;
    if (!state) return;
    this.dirty = true;
    this.saved = false;
    const now = this.now();
    const today = utcDay(now);
    const current = state.days.at(-1);
    if (current?.date === today) return current;
    state.days = state.days.filter((day) => currentDate(day.date, now));
    const last = state.days.find((day) => day.date === today);
    if (last) return last;
    const created = emptyDay(today);
    state.days.push(created);
    return created;
  }

  count(key: 'sessions' | 'runtimeErrors'): void {
    const day = this.day();
    if (day) add(day, key);
  }

  tool(failed: boolean): void {
    const day = this.day();
    if (!day) return;
    add(day, 'toolCalls');
    if (failed) add(day, 'toolFailures');
  }

  /** Match the local usage log. Retries each contribute their own consumed tokens. */
  usage(rec: Usage): void {
    const day = this.day();
    if (!day) return;
    add(day, 'usageRecords');
    add(day, 'tokensIn', rec.promptTokens);
    add(day, 'tokensOut', rec.completionTokens);
    add(day, 'tokensCached', rec.cacheHitTokens);
    if (rec.outcome === 'failed') add(day, 'failedRecords');
  }

  private persist(): void {
    if (!this.state || this.saved) return;
    try {
      writeState(this.file, JSON.stringify(this.state) + '\n');
      this.saved = true;
    }
    catch { /* Counters stay in memory if the deployment directory is read-only. */ }
  }

  send(): Promise<void> {
    if (this.flight) return this.flight.promise;
    if (!this.state || !this.dirty) return Promise.resolve();
    const state = this.state;
    state.days = state.days.filter((day) => currentDate(day.date, this.now()));
    if (!state.days.length) return Promise.resolve();
    const payload = JSON.stringify(state);
    this.persist();
    this.dirty = false;
    const stop = new AbortController();
    const promise = this.publish(payload, stop.signal).then((ok) => {
      // A response from a revoked grant must never replace a new installation's state.
      if (this.state !== state) return;
      if (!ok) this.dirty = true;
      else if (!this.dirty) {
        const today = utcDay(this.now());
        state.days = state.days.filter((day) => day.date === today);
        if (!state.days.length) state.days.push(emptyDay(today));
        this.saved = false;
        this.persist();
      }
    }).finally(() => {
      if (this.flight?.stop === stop) this.flight = undefined;
    });
    this.flight = { stop, promise };
    return promise;
  }

  private async publish(body: string, signal: AbortSignal): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
        redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
      });
      await res.body?.cancel();
      return res.status === 204;
    } catch { return false; }
  }

  /** Share a single shutdown budget with an in-flight request and any counts accrued since it started. */
  async stop(): Promise<void> {
    this.clear();
    this.persist();
    const state = this.state;
    if (!state) return;
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        if (this.state === state) this.flight?.stop.abort();
        resolve();
      }, STOP_TIMEOUT_MS);
    });
    try {
      const prior = this.flight;
      if (prior) await Promise.race([prior.promise, timeout]);
      if (!expired && this.state === state && this.dirty) await Promise.race([this.send(), timeout]);
    } finally {
      clearTimeout(timer);
      if (this.state === state) {
        this.persist();
        this.state = null;
        this.flight = undefined;
      }
    }
  }
}
