/**
 * 事件库:按 run 分片的 JSONL,`data/runs/<run>/events.jsonl` 一行一个 EventEnvelope。
 * cursor 跨 run 全局单调:开机时从已有分片的末行续号。当前 run 常驻内存,更早的
 * 分片按 cursor / ts 区间按需装载,只缓存最近一次查询读到的那些;range / around / grep
 * 跨分片作答。
 */
import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import type {
  EventEnvelope,
  EventGrepHit,
  EventGrepQuery,
  EventRangeQuery,
  EventStore,
  Logger,
} from './types.ts';
import { listRuns, runsDirOf } from './run.ts';
import { nullLogger, parseTimeIn, SYSTEM_TIMEZONE } from './util.ts';

export interface JsonlEventStoreOptions {
  dataDir: string;
  /** 当前 run id;新事件写进它的分片 */
  run: string;
  log?: Logger;
  /** 不带偏移的 fromTs / toTs 按这个时区的墙钟读;缺省本机时区 */
  timezone?: string;
}

interface Segment {
  run: string;
  file: string;
  first: number;
  last: number;
  firstAtMs: number;
  lastAtMs: number;
  /** 装载后的记录,按 cursor 升序 */
  events: EventEnvelope[] | null;
  /** 首次按 senderKey 查时填入。卸载正文后只保留数字，不持有原始标识。 */
  senders?: Set<number>;
}

const EDGE_BYTES = 64 * 1024;
const EVENTS_FILE = 'events.jsonl';

function parseLine(line: string): EventEnvelope | null {
  try {
    const e = JSON.parse(line) as EventEnvelope;
    return Number.isInteger(e.cursor) && typeof e.ts === 'string' ? e : null;
  } catch {
    return null;
  }
}

/** 从一端逐块找第一条有效记录。先按换行字节拼完一行，再解码跨块的 UTF-8 字符。 */
function readEdge(fd: number, size: number, tail: boolean): EventEnvelope | null {
  const parts: Buffer[] = [];
  for (let read = 0; read < size;) {
    const length = Math.min(size - read, EDGE_BYTES);
    const start = tail ? size - read - length : read;
    const chunk = Buffer.alloc(length);
    for (let filled = 0; filled < length;) {
      const n = readSync(fd, chunk, filled, length - filled, start + filled);
      if (!n) throw new Error('读取事件分片时文件被截断');
      filled += n;
    }
    read += length;
    let edge = tail ? length : 0;
    for (;;) {
      const nl = tail ? chunk.subarray(0, edge).lastIndexOf(10) : chunk.indexOf(10, edge);
      const part = tail ? chunk.subarray(nl + 1, edge) : chunk.subarray(edge, nl < 0 ? length : nl);
      if (part.length) parts.push(part);
      if (nl < 0 && read < size) break;
      if (parts.length) {
        const line = parts.length === 1 ? parts[0] : Buffer.concat(tail ? parts.reverse() : parts);
        const event = parseLine(line.toString('utf8').trim());
        if (event) return event;
        parts.length = 0;
      }
      if (nl < 0) break;
      edge = tail ? nl : nl + 1;
    }
  }
  return null;
}

function readEdges(file: string): { first: EventEnvelope; last: EventEnvelope } | null {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const first = readEdge(fd, size, false);
    if (!first) return null;
    return { first, last: readEdge(fd, size, true) ?? first };
  } finally {
    closeSync(fd);
  }
}

/** 时间区间(含端点)的毫秒端点。事件 ts 带各自写入时的偏移,只按时刻比较。 */
function timeWindow(q: { fromTs?: string; toTs?: string }, timezone: string): { fromMs: number; toMs: number } {
  return {
    fromMs: q.fromTs === undefined ? -Infinity : parseTimeIn(timezone, q.fromTs),
    toMs: q.toTs === undefined ? Infinity : parseTimeIn(timezone, q.toTs),
  };
}

function outside(e: EventEnvelope, q: { fromTs?: string; toTs?: string }, fromMs: number, toMs: number): boolean {
  if (q.fromTs === undefined && q.toTs === undefined) return false;
  const atMs = Date.parse(e.ts);
  return atMs < fromMs || atMs > toMs;
}

function lowerBound(events: EventEnvelope[], cursor: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].cursor < cursor) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class JsonlEventStore implements EventStore {
  private readonly log: Logger;
  private readonly run: string;
  private readonly timezone: string;
  private readonly segments: Segment[] = [];
  private readonly current: Segment;
  /** 下一条事件拿到的 cursor */
  private next = 1;
  /** 当前分片由本实例独占写入。打开时已有的字节（含残行）和成功追加的完整行都保留。 */
  private savedBytes = 0;
  private separateLine = false;
  private writeFailed = false;
  private appendListeners: Array<(e: EventEnvelope) => void> = [];
  /**
   * 最近一次查询(get / range / around / grep,grep 为每条命中取上下文的 around 也各算一次)
   * 读到的历史分片。其余历史分片在查询结束时、以及从磁盘装载新分片之前释放,所以缓存里的
   * 历史分片不超过一次查询要读的那些;连续查询落在同一批分片上时不重读磁盘。
   */
  private readonly touched = new Set<Segment>();

  constructor(opts: JsonlEventStoreOptions) {
    this.log = opts.log ?? nullLogger();
    this.run = opts.run;
    this.timezone = opts.timezone ?? SYSTEM_TIMEZONE;
    const runsDir = runsDirOf(opts.dataDir);
    for (const id of listRuns(opts.dataDir)) {
      if (id === this.run) continue;
      const file = join(runsDir, id, EVENTS_FILE);
      if (!existsSync(file)) continue;
      let edges: { first: EventEnvelope; last: EventEnvelope } | null;
      try {
        edges = readEdges(file);
      } catch (error) {
        this.log.warn('事件分片读不出头尾,跳过', { run: id, err: error });
        continue;
      }
      if (!edges) continue;
      this.segments.push({
        run: id, file, first: edges.first.cursor, last: edges.last.cursor,
        firstAtMs: Date.parse(edges.first.ts), lastAtMs: Date.parse(edges.last.ts), events: null,
      });
      this.next = Math.max(this.next, edges.last.cursor + 1);
    }
    // run id 里是写入时区的墙钟时间,换过时区或跨夏令时后字典序不等于时间序;游标才是
    this.segments.sort((a, b) => a.first - b.first);
    const currentFile = join(runsDir, this.run, EVENTS_FILE);
    mkdirSync(join(runsDir, this.run), { recursive: true });
    this.current = { run: this.run, file: currentFile, first: 0, last: 0, firstAtMs: 0, lastAtMs: 0, events: [] };
    if (existsSync(currentFile)) {
      const raw = readFileSync(currentFile);
      this.savedBytes = raw.length;
      this.separateLine = raw.length > 0 && raw.at(-1) !== 10;
      this.current.events = this.parseAll(raw.toString('utf8'), this.run);
      const events = this.current.events;
      if (events.length) {
        this.current.first = events[0].cursor;
        this.current.last = events[events.length - 1].cursor;
        this.current.firstAtMs = Date.parse(events[0].ts);
        this.current.lastAtMs = Date.parse(events[events.length - 1].ts);
        this.next = Math.max(this.next, this.current.last + 1);
      }
    }
    this.segments.push(this.current);
  }

  private parseAll(raw: string, run: string): EventEnvelope[] {
    const out: EventEnvelope[] = [];
    let skipped = 0;
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const e = parseLine(t);
      if (!e) { skipped++; continue; }
      if (out.length && e.cursor <= out[out.length - 1].cursor) { skipped++; continue; }
      out.push(e);
    }
    if (skipped) this.log.warn('事件分片有损坏或乱序行,已跳过', { run, skipped });
    return out;
  }

  private load(segment: Segment): EventEnvelope[] {
    if (segment !== this.current) this.touched.add(segment);
    if (segment.events) return segment.events;
    this.releaseUntouched();
    let raw = '';
    try {
      raw = readFileSync(segment.file, 'utf8');
    } catch (error) {
      this.log.warn('事件分片读取失败', { run: segment.run, err: error });
      return [];
    }
    segment.events = this.parseAll(raw, segment.run);
    return segment.events;
  }

  /**
   * 只排除肯定不含此键的分片。摘要相同的行仍在原查询中逐项比较原始键。
   * 早期 Node 22 没有 crc32，沿用完整扫描。
   */
  private bySender(segment: Segment, key: string | undefined): EventEnvelope[] {
    if (typeof key !== 'string' || !zlib.crc32) return this.load(segment);
    if (!segment.senders) {
      const events = this.load(segment);
      if (!segment.events) return []; // 读取失败不能记为“这个分片没有此键”。
      const keys = new Set<number>();
      for (const event of events) if (typeof event.senderKey === 'string') keys.add(zlib.crc32(event.senderKey));
      segment.senders = keys;
    }
    return segment.senders.has(zlib.crc32(key)) ? this.load(segment) : [];
  }

  private releaseUntouched(): void {
    for (const s of this.segments) {
      if (s !== this.current && !this.touched.has(s)) s.events = null;
    }
  }

  private query<T>(read: () => T): T {
    this.touched.clear();
    try {
      return read();
    } finally {
      this.releaseUntouched();
    }
  }

  private appendLine(line: Buffer): void {
    const fd = openSync(this.current.file, 'a+');
    try {
      if (this.writeFailed && fstatSync(fd).size !== this.savedBytes) {
        const message = '事件分片在追加失败后长度已改变，停止追加，需重新装载';
        this.log.warn(message, { run: this.run });
        throw new Error(message);
      }
      try {
        appendFileSync(fd, line);
      } catch (error) {
        // 仅在本次打开的文件上回退与所写内容一致的残行。重试时文件可能已替换。
        const added = fstatSync(fd).size - this.savedBytes;
        if (added > 0 && added < line.length) {
          const tail = Buffer.alloc(added);
          const n = readSync(fd, tail, 0, added, this.savedBytes);
          if (n === added && tail.equals(line.subarray(0, added))) ftruncateSync(fd, this.savedBytes);
        }
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }

  append(e: Omit<EventEnvelope, 'cursor'>): EventEnvelope {
    const envelope: EventEnvelope = { ...e, cursor: this.next, run: this.run };
    const line = Buffer.from((this.separateLine ? '\n' : '') + JSON.stringify(envelope) + '\n');
    try {
      this.appendLine(line);
    } catch (error) {
      this.writeFailed = true;
      throw error;
    }
    this.writeFailed = false;
    this.savedBytes += line.length;
    this.separateLine = false;
    this.next++;
    const events = this.current.events!;
    events.push(envelope);
    if (this.current.senders && typeof envelope.senderKey === 'string') this.current.senders.add(zlib.crc32(envelope.senderKey));
    const atMs = Date.parse(envelope.ts);
    if (events.length === 1) { this.current.first = envelope.cursor; this.current.firstAtMs = atMs; }
    this.current.last = envelope.cursor;
    this.current.lastAtMs = atMs;
    for (const cb of this.appendListeners) {
      try { cb(envelope); } catch { /* 观察者异常不影响主流程 */ }
    }
    return envelope;
  }

  /** 事件追加订阅，供 WebUI 实时观察。 */
  onAppend(cb: (e: EventEnvelope) => void): void {
    this.appendListeners.push(cb);
  }

  /** 当前 run 分片里的条数 */
  currentCount(): number {
    return this.current.events!.length;
  }

  get(cursor: number): EventEnvelope | undefined {
    if (!Number.isInteger(cursor) || cursor < 1) return undefined;
    const segment = this.segments.find((s) => s.first <= cursor && cursor <= s.last);
    if (!segment) return undefined;
    return this.query(() => {
      const events = this.load(segment);
      const i = lowerBound(events, cursor);
      return events[i]?.cursor === cursor ? events[i] : undefined;
    });
  }

  latestCursor(): number {
    return this.next - 1;
  }

  private segmentsIn(q: { fromCursor?: number; toCursor?: number; fromTs?: string; toTs?: string }): Segment[] {
    const { fromMs, toMs } = timeWindow(q, this.timezone);
    return this.segments.filter((s) => {
      if (s.last === 0) return s === this.current;
      if (q.fromCursor !== undefined && s.last < q.fromCursor) return false;
      if (q.toCursor !== undefined && s.first > q.toCursor) return false;
      if (s.lastAtMs < fromMs || s.firstAtMs > toMs) return false;
      return true;
    });
  }

  range(q: EventRangeQuery): EventEnvelope[] {
    return this.query(() => {
      const steps = this.scanRange(q);
      for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
      }
    });
  }

  /**
   * 与 range 共用一次扫描，每读完一个分片让出一次事件循环。让出期间追加的事件，所在分片还没读到时会进结果；
   * 要固定上界就给 toCursor。
   */
  async rangeAsync(q: EventRangeQuery): Promise<EventEnvelope[]> {
    this.touched.clear();
    try {
      const steps = this.scanRange(q);
      for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      this.releaseUntouched();
    }
  }

  /** 每读完一个分片 yield 一次。 */
  private *scanRange(q: EventRangeQuery): Generator<void, EventEnvelope[]> {
    const limit = q.limit !== undefined && q.limit >= 0 ? q.limit : undefined;
    const { fromMs, toMs } = timeWindow(q, this.timezone);
    // 无起点区间的 limit 查询只要最近的几条:从尾部分片倒着凑,不触碰更早的历史
    if (limit !== undefined && q.fromCursor === undefined && q.fromTs === undefined) {
      if (limit === 0) return [];
      const matched: EventEnvelope[] = [];
      for (const segment of [...this.segmentsIn(q)].reverse()) {
        const events = this.bySender(segment, q.senderKey);
        for (let i = events.length - 1; i >= 0; i--) {
          const e = events[i];
          if (q.toCursor !== undefined && e.cursor > q.toCursor) continue;
          if (outside(e, q, fromMs, toMs)) continue;
          if (q.senderKey !== undefined && e.senderKey !== q.senderKey) continue;
          if (q.source !== undefined && e.source !== q.source) continue;
          if (q.origin !== undefined && e.origin !== q.origin) continue;
          matched.push(e);
          if (matched.length >= limit) { matched.reverse(); return matched; }
        }
        yield;
      }
      matched.reverse();
      return matched;
    }
    const matched: EventEnvelope[] = [];
    for (const segment of this.segmentsIn(q)) {
      const events = this.bySender(segment, q.senderKey);
      const start = q.fromCursor !== undefined ? lowerBound(events, q.fromCursor) : 0;
      for (let i = start; i < events.length; i++) {
        const e = events[i];
        if (q.toCursor !== undefined && e.cursor > q.toCursor) break;
        if (outside(e, q, fromMs, toMs)) continue;
        if (q.senderKey !== undefined && e.senderKey !== q.senderKey) continue;
        if (q.source !== undefined && e.source !== q.source) continue;
        if (q.origin !== undefined && e.origin !== q.origin) continue;
        matched.push(e);
      }
      yield;
    }
    // limit从区间尾部取(最近优先),返回仍按游标升序
    if (limit !== undefined && matched.length > limit) {
      return matched.slice(matched.length - limit);
    }
    return matched;
  }

  around(cursor: number, before: number, after: number): EventEnvelope[] {
    const latest = this.latestCursor();
    if (latest === 0) return [];
    const center = Math.min(Math.max(cursor, 1), latest);
    return this.range({ fromCursor: center - Math.max(0, before), toCursor: center + Math.max(0, after) });
  }

  grep(q: EventGrepQuery): EventGrepHit[] {
    return this.query(() => this.scanGrep(q));
  }

  private scanGrep(q: EventGrepQuery): EventGrepHit[] {
    const kw = q.keyword.toLowerCase();
    const ctx = Math.max(0, q.context);
    const { fromMs, toMs } = timeWindow(q, this.timezone);
    const hits: EventGrepHit[] = [];
    for (const segment of this.segmentsIn(q)) {
      for (const e of this.bySender(segment, q.senderKey)) {
        if (q.senderKey !== undefined && e.senderKey !== q.senderKey) continue;
        if (q.source !== undefined && e.source !== q.source) continue;
        if (q.origin !== undefined && e.origin !== q.origin) continue;
        if (outside(e, q, fromMs, toMs)) continue;
        if (!e.text.toLowerCase().includes(kw)) continue;
        // 邻近记录不经过筛选；重叠窗口保持分开。
        hits.push({ hitCursor: e.cursor, events: this.around(e.cursor, ctx, ctx) });
        if (q.limit !== undefined && hits.length >= q.limit) return hits;
      }
    }
    return hits;
  }

  /**
   * 清空当前 run 的分片(web 运维动作):删文件与内存里这一段,游标不回退,
   * 更早的 run 不受影响。返回清掉的条数。
   */
  clear(): number {
    const n = this.current.events!.length;
    if (existsSync(this.current.file)) rmSync(this.current.file);
    this.current.events = [];
    this.current.senders = undefined;
    this.savedBytes = 0;
    this.separateLine = false;
    this.writeFailed = false;
    this.current.first = 0;
    this.current.last = 0;
    this.current.firstAtMs = 0;
    this.current.lastAtMs = 0;
    this.log.warn('当前 run 的事件分片已清空', { cleared: n, run: this.run });
    return n;
  }
}
