import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsonlEventStore } from '../../src/core/event-store.ts';
import { nullLogger } from '../../src/core/util.ts';
import { makeTmpDir } from './helpers.ts';

const RUN_A = 'r-20260101-000000-aaaa';
const RUN_B = 'r-20260101-000100-bbbb';
const RUN_C = 'r-20260101-000200-cccc';

/** 记录分片装载，可在写完正文、写换行前模拟中断。 */
const fsHooks = vi.hoisted(() => ({ reads: [] as string[], interrupt: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    appendFileSync: (file: string | number, data: string | Buffer) => {
      if (!fsHooks.interrupt) return actual.appendFileSync(file, data);
      fsHooks.interrupt = false;
      actual.appendFileSync(file, Buffer.from(data).subarray(0, -1));
      throw new Error('写入中断');
    },
    readFileSync: (file: string, ...rest: unknown[]) => {
      fsHooks.reads.push(String(file));
      return actual.readFileSync(file, ...rest as []);
    },
  };
});

/** 记下每一级日志的调用,用来断言装载期/写盘期的机械告警。 */
function spyLogger() {
  const base = nullLogger();
  const calls: Array<{ level: string; msg: string; data?: unknown }> = [];
  const mk = (level: string) => (msg: string, data?: unknown) => { calls.push({ level, msg, data }); };
  return {
    calls,
    log: { ...base, debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error'), child: () => base },
  };
}

function seed(store: JsonlEventStore, n: number, offset = 0): void {
  for (let i = 1 + offset; i <= n + offset; i++) {
    store.append({
      type: 'qq.message',
      ts: `2026-07-17T10:${String(i).padStart(2, '0')}:00.000+08:00`,
      source: i % 2 === 0 ? 'qq' : 'web',
      origin: 'external',
      text: `第${i}条消息 msg-${i}`,
      senderKey: i % 3 === 0 ? 'alice' : 'bob',
    });
  }
}

describe('JsonlEventStore', () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const open = (run = RUN_A, log = nullLogger()) => new JsonlEventStore({ dataDir: tmp.dir, run, log, timezone: 'Asia/Shanghai' });
  const fileOf = (run: string) => join(tmp.dir, 'runs', run, 'events.jsonl');
  beforeEach(() => (tmp = makeTmpDir(), fsHooks.reads.length = 0));
  afterEach(() => tmp.cleanup());

  it('append游标从1递增,get/latestCursor一致,记录带 run', () => {
    const store = open();
    expect(store.latestCursor()).toBe(0);
    seed(store, 5);
    expect(store.latestCursor()).toBe(5);
    expect(store.get(1)?.text).toContain('第1条');
    expect(store.get(5)?.cursor).toBe(5);
    expect(store.get(5)?.run).toBe(RUN_A);
    expect(store.get(0)).toBeUndefined();
    expect(store.get(6)).toBeUndefined();
    expect(existsSync(fileOf(RUN_A))).toBe(true);
  });

  it('写入失败的事件不占游标、不出现在查询或订阅中，重试只保存一份', () => {
    const store = open();
    const seen: number[] = [];
    store.onAppend(event => seen.push(event.cursor));
    const file = fileOf(RUN_A);
    mkdirSync(file);
    expect(() => seed(store, 1)).toThrow();
    expect(store.latestCursor()).toBe(0);
    expect(store.currentCount()).toBe(0);
    expect(store.get(1)).toBeUndefined();
    expect(store.range({})).toEqual([]);
    expect(seen).toEqual([]);

    rmdirSync(file);
    seed(store, 1);
    expect(seen).toEqual([1]);
    expect(open(RUN_B).range({})).toEqual([store.get(1)]);
  });

  it('追加失败后换回的分片含新记录，重试保留原文件并提示重新装载', () => {
    const spy = spyLogger();
    const store = open(RUN_A, spy.log);
    const file = fileOf(RUN_A);
    mkdirSync(file);
    expect(() => seed(store, 1)).toThrow();
    rmdirSync(file);
    seed(open(), 2);
    const restored = readFileSync(file);

    expect(() => seed(store, 1)).toThrow();
    expect(readFileSync(file)).toEqual(restored);
    expect(spy.calls.some(c => c.level === 'warn')).toBe(true);
    expect(open(RUN_B).latestCursor()).toBe(2);
  });

  it('写换行前中断，重启后仍按游标读到下一条成功追加的事件', () => {
    const store = open();
    seed(store, 1);
    fsHooks.interrupt = true;
    expect(() => seed(store, 1, 1)).toThrow('写入中断');
    expect(open(RUN_B).latestCursor()).toBe(1);
    seed(store, 1, 2);
    const recovered = open(RUN_B);
    expect(recovered.range({})).toEqual(store.range({}));
    expect(recovered.get(2)?.text).toBe('第3条消息 msg-3');
  });

  it('同一分片的残行留在原处，新事件从下一行开始', () => {
    seed(open(), 1);
    const file = fileOf(RUN_A);
    appendFileSync(file, '{"cursor":2,"text":"半条');
    const prefix = readFileSync(file, 'utf8');
    const resumed = open();
    seed(resumed, 1, 1);
    expect(readFileSync(file, 'utf8').startsWith(prefix + '\n')).toBe(true);
    expect(open(RUN_B).range({}).map(e => e.text)).toEqual(['第1条消息 msg-1', '第2条消息 msg-2']);
  });

  it('分片首尾的长行跨过读取边界，损坏的行不影响取号', () => {
    const a = open(RUN_A);
    const event = { type: 'probe.message', source: 'probe', ts: '2026-07-17T10:00:00Z', origin: 'external' } as const;
    const first = a.append({ ...event, text: '首'.repeat(48_000) });
    const b = open(RUN_B);
    expect(b.latestCursor()).toBe(first.cursor);
    expect(b.get(first.cursor)).toEqual(first);
    const middle = b.append({ ...event, text: '短' });
    const last = b.append({ ...event, text: '末'.repeat(48_000) });
    appendFileSync(fileOf(RUN_B), '{"text":"' + '断'.repeat(24_000));

    const c = open(RUN_C);
    expect(c.latestCursor()).toBe(last.cursor);
    expect(c.get(last.cursor)).toEqual(last);
    expect(c.append({ ...event, text: '新' }).cursor).toBe(last.cursor + 1);
    expect(c.range({ toCursor: last.cursor })).toEqual([first, middle, last]);
  });

  it('archive-only 投递语义跨重启往返', () => {
    const store = open();
    store.append({
      type: 'bilibili.danmaku',
      ts: '2026-07-17T10:00:00.000+08:00',
      source: 'bilibili',
      origin: 'external',
      contextDelivery: 'archive-only',
      text: '只归档',
    });
    store.append({
      type: 'qq.message',
      ts: '2026-07-17T10:01:00.000+08:00',
      source: 'qq',
      origin: 'external',
      text: '旧语义',
    });

    const reloaded = open();
    expect(reloaded.get(1)?.contextDelivery).toBe('archive-only');
    expect(reloaded.get(2)?.contextDelivery).toBeUndefined();
  });

  it('range按游标/时间/人/来源过滤,limit从尾部取但升序返回', () => {
    const store = open();
    seed(store, 10);
    expect(store.range({ fromCursor: 3, toCursor: 6 }).map((e) => e.cursor)).toEqual([3, 4, 5, 6]);
    expect(store.range({ fromTs: '2026-07-17T10:08:00' }).map((e) => e.cursor)).toEqual([8, 9, 10]);
    expect(store.range({ senderKey: 'alice' }).map((e) => e.cursor)).toEqual([3, 6, 9]);
    expect(store.range({ source: 'qq' }).map((e) => e.cursor)).toEqual([2, 4, 6, 8, 10]);
    // limit最近优先,仍升序
    expect(store.range({ limit: 3 }).map((e) => e.cursor)).toEqual([8, 9, 10]);
    expect(store.range({ fromCursor: 2, toCursor: 9, limit: 2 }).map((e) => e.cursor)).toEqual([8, 9]);
  });

  it('无起点的 limit 查询从当前分片倒着凑,不装载更早的历史', () => {
    const a = open(RUN_A); seed(a, 10);
    const b = open(RUN_B); seed(b, 10, 10); // cursor 11..20,RUN_B 为当前 run
    fsHooks.reads.length = 0;
    expect(b.range({ limit: 5 }).map((e) => e.cursor)).toEqual([16, 17, 18, 19, 20]);
    // 尾部在内存里就够了:连当前分片都不必重读,更没碰 RUN_A
    expect(fsHooks.reads).toEqual([]);
    expect(b.range({ senderKey: 'alice', limit: 2 }).map((e) => e.cursor)).toEqual([15, 18]);
    expect(fsHooks.reads).toEqual([]);
    // 起点查询不受影响,仍按需装载旧分片
    expect(b.range({ fromCursor: 2, toCursor: 4 }).map((e) => e.cursor)).toEqual([2, 3, 4]);
    expect(fsHooks.reads.some((f) => f.includes(RUN_A))).toBe(true);
  });

  it('rangeAsync 与 range 结果相同,读完一个分片就让出事件循环', async () => {
    seed(open(RUN_A), 6);
    seed(open(RUN_B), 6, 6);
    const store = open(RUN_C);
    seed(store, 6, 12);
    for (const q of [{ source: 'qq', limit: 100 }, { fromCursor: 3, toCursor: 15 }, { senderKey: 'alice' }]) {
      const pending = open(RUN_C).rangeAsync(q);
      let settled = false;
      void pending.then(() => { settled = true; });
      // 三个分片要让出三次;一次事件循环之后还没读完,说明读分片之间别的回调能跑。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(await pending).toEqual(store.range(q));
    }
  });

  it('按发送者查重不反复装载未命中的旧分片，命中时仍按原条件过滤', async () => {
    const a = open(RUN_A); seed(a, 6);
    const b = open(RUN_B); seed(b, 6, 6);
    const store = open(RUN_C);
    const miss = { source: 'qq', senderKey: 'new-id', limit: 2 };
    expect(store.range(miss)).toEqual([]);
    // 两个历史文件的正文都可以在只读当前分片后卸载。
    seed(store, 1, 12);
    expect(store.get(13)?.run).toBe(RUN_C);
    fsHooks.reads.length = 0;
    expect(await store.rangeAsync({ ...miss, senderKey: 'another-id' })).toEqual([]);
    expect(store.grep({ keyword: 'msg', context: 1, senderKey: 'unseen' })).toEqual([]);
    expect(fsHooks.reads).toEqual([]);
    expect(store.range({ senderKey: 'alice', source: 'qq', fromCursor: 1, toCursor: 7 })
      .map((event) => event.cursor)).toEqual([6]);
    expect(store.range({ senderKey: 'alice', source: 'web', limit: 1 }).map((event) => event.cursor)).toEqual([9]);
    expect(store.grep({ keyword: 'msg', context: 1, senderKey: 'alice', source: 'qq' })
      .map((event) => event.hitCursor)).toEqual([6, 12]);
    const cursor = store.append({ source: 'qq', origin: 'external', senderKey: miss.senderKey,
      type: 'message', text: 'added', ts: '2026-07-17T11:00:00.000+08:00' }).cursor;
    expect(store.range(miss).map((event) => event.cursor)).toEqual([cursor]);
    expect(store.clear()).toBe(2);
    expect(store.range(miss)).toEqual([]);
    expect(open(RUN_C).range({ senderKey: 'alice' }).map((event) => event.cursor)).toEqual([3, 6, 9, 12]);
  });

  it('分片暂时无法读取，恢复后仍可按发送者找到历史记录', () => {
    const a = open(RUN_A); seed(a, 6);
    const b = open(RUN_B);
    const file = fileOf(RUN_A);
    renameSync(file, file + '.tmp');
    try {
      expect(b.range({ senderKey: 'alice' })).toEqual([]);
    } finally {
      renameSync(file + '.tmp', file);
    }
    expect(b.range({ senderKey: 'alice' }).map((e) => e.cursor)).toEqual([3, 6]);
  });


  it('历史分片只缓存最近一次查询读到的:同批分片上的连续查询各分片只读一次磁盘', () => {
    const a = open(RUN_A); seed(a, 6);      // 1..6
    const b = open(RUN_B); seed(b, 6, 6);   // 7..12
    const store = open(RUN_C);
    const readsOf = (run: string) => fsHooks.reads.filter((f) => f.includes(run)).length;
    fsHooks.reads.length = 0;
    expect(store.get(1)?.cursor).toBe(1);
    expect(store.get(2)?.cursor).toBe(2);
    expect(readsOf(RUN_A)).toBe(1);
    // 换到 RUN_B 的查询结束后 RUN_A 被释放,再查 RUN_A 要重读
    expect(store.get(7)?.cursor).toBe(7);
    expect(store.get(3)?.cursor).toBe(3);
    expect(readsOf(RUN_A)).toBe(2);
    // grep 为每条命中取上下文,每个分片仍只读一次
    fsHooks.reads.length = 0;
    expect(store.grep({ keyword: '条消息', context: 1 }).map((h) => h.hitCursor)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(readsOf(RUN_A)).toBe(0);
    expect(readsOf(RUN_B)).toBe(1);
  });

  it('clear 只清当前 run 的分片,游标不回退,重启后仍从续号处起', () => {
    const store = open();
    seed(store, 5);
    expect(store.clear()).toBe(5);
    expect(store.latestCursor()).toBe(5);
    expect(store.currentCount()).toBe(0);
    expect(store.range({})).toEqual([]);
    expect(existsSync(fileOf(RUN_A))).toBe(false);
    seed(store, 1);
    expect(store.get(6)?.cursor).toBe(6);
    expect(store.get(1)).toBeUndefined();
    const reloaded = open();
    expect(reloaded.latestCursor()).toBe(6);
  });

  it('around边界截断', () => {
    const store = open();
    seed(store, 5);
    expect(store.around(3, 1, 1).map((e) => e.cursor)).toEqual([2, 3, 4]);
    expect(store.around(1, 3, 1).map((e) => e.cursor)).toEqual([1, 2]);
    expect(store.around(5, 1, 3).map((e) => e.cursor)).toEqual([4, 5]);
    expect(store.around(3, 0, 0).map((e) => e.cursor)).toEqual([3]);
  });

  it('grep不区分大小写,附上下文,重叠不合并,limit限组数', () => {
    const store = open();
    seed(store, 10);
    const hits = store.grep({ keyword: 'MSG-4', context: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0].hitCursor).toBe(4);
    expect(hits[0].events.map((e) => e.cursor)).toEqual([3, 4, 5]);

    // "msg-1"命中1和10,两组独立
    const multi = store.grep({ keyword: 'msg-1', context: 2 });
    expect(multi.map((h) => h.hitCursor)).toEqual([1, 10]);
    expect(multi[0].events.map((e) => e.cursor)).toEqual([1, 2, 3]);
    expect(multi[1].events.map((e) => e.cursor)).toEqual([8, 9, 10]);

    // 相邻命中窗口重叠也不合并
    const all = store.grep({ keyword: '条消息', context: 2 });
    expect(all).toHaveLength(10);

    const limited = store.grep({ keyword: '条消息', context: 0, limit: 3 });
    expect(limited.map((h) => h.hitCursor)).toEqual([1, 2, 3]);

    // 过滤条件组合
    const byPerson = store.grep({ keyword: '条消息', context: 0, senderKey: 'alice' });
    expect(byPerson.map((h) => h.hitCursor)).toEqual([3, 6, 9]);
  });

  it('同一 run 重载:读回全部事件,游标续增,损坏行跳过并报一次', () => {
    const store = open();
    seed(store, 3);
    appendFileSync(fileOf(RUN_A), '{broken json\n', 'utf8');
    const spy = spyLogger();
    const store2 = open(RUN_A, spy.log);
    expect(store2.latestCursor()).toBe(3);
    expect(store2.get(2)?.text).toContain('第2条');
    const e = store2.append({ type: 'qq.message', ts: '2026-07-17T11:00:00.000+08:00', source: 'qq', origin: 'external', text: '重启后' });
    expect(e.cursor).toBe(4);
    expect(spy.calls.filter((c) => c.level === 'warn').map((c) => c.data)).toEqual([{ run: RUN_A, skipped: 1 }]);
  });

  it('新 run 从上一分片末行续号;跨分片的 get / range / around / grep 都按 cursor 作答', () => {
    const a = open(RUN_A);
    seed(a, 3);
    const b = open(RUN_B);
    expect(b.latestCursor()).toBe(3);
    expect(b.currentCount()).toBe(0);
    seed(b, 2, 3);
    expect(b.latestCursor()).toBe(5);
    expect(b.get(2)?.run).toBe(RUN_A);
    expect(b.get(5)?.run).toBe(RUN_B);
    expect(b.range({ fromCursor: 2 }).map((e) => e.cursor)).toEqual([2, 3, 4, 5]);
    expect(b.range({ source: 'qq' }).map((e) => e.cursor)).toEqual([2, 4]);
    expect(b.around(4, 2, 1).map((e) => e.cursor)).toEqual([2, 3, 4, 5]);
    expect(b.grep({ keyword: 'msg-1', context: 0 }).map((h) => h.hitCursor)).toEqual([1]);
    // 只按 ts 切时,早于区间的分片不装载也不参与
    expect(b.range({ fromTs: '2026-07-17T10:04:00' }).map((e) => e.cursor)).toEqual([4, 5]);
  });

  it('换过时区的历史分片按游标排,时间区间按时刻比较', () => {
    // A 按 +08:00 写,B 晚 5 分钟按 -05:00 写:两者的 run id 与 ts 字典序都与时间序相反
    const a = open('r-20260718-020000-aaaa');
    a.append({ type: 'qq.message', ts: '2026-07-18T02:00:00.000+08:00', source: 'qq', origin: 'external', text: 'A' });
    const b = open('r-20260717-130500-bbbb');
    b.append({ type: 'qq.message', ts: '2026-07-17T13:05:00.000-05:00', source: 'qq', origin: 'external', text: 'B' });
    const c = open(RUN_C);
    expect(c.range({ limit: 1 }).map((e) => e.text)).toEqual(['B']);
    expect(c.range({ fromTs: '2026-07-17T18:03:00Z' }).map((e) => e.text)).toEqual(['B']);
  });

  it('分片里乱序或重复的 cursor 行按损坏跳过', () => {
    const rows = [
      { type: 'qq.message', ts: '2026-08-27T10:00:00.000+08:00', source: 'qq', origin: 'external', text: '一', cursor: 1 },
      { type: 'qq.message', ts: '2026-08-27T10:01:00.000+08:00', source: 'qq', origin: 'external', text: '二', cursor: 2 },
      { type: 'opening', ts: '2026-08-27T10:02:00.000+08:00', source: 'persona', origin: 'internal', text: '三', cursor: 1 },
      { type: 'qq.message', ts: '2026-08-27T10:03:00.000+08:00', source: 'qq', origin: 'external', text: '四', cursor: 3 },
    ];
    mkdirSync(join(tmp.dir, 'runs', RUN_A), { recursive: true });
    writeFileSync(fileOf(RUN_A), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const spy = spyLogger();
    const store = open(RUN_A, spy.log);
    expect(store.latestCursor()).toBe(3);
    expect(store.range({}).map((e) => e.text)).toEqual(['一', '二', '四']);
    expect(spy.calls.filter((c) => c.level === 'warn').map((c) => c.data)).toEqual([{ run: RUN_A, skipped: 1 }]);
  });
});
