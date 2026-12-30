import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercise the Android serializer and acknowledgement parser against a real
// World listener. Restrict networking to this process's temporary loopback port.
export async function checkNativeWire(worldDir, java, classpath) {
  const load = file => import(pathToFileURL(join(worldDir, file)));
  await load('test/fixtures/loopback-only.mjs');
  const { TinaMobileWorld } = await load('src/world.mjs');
  const run = (...args) => JSON.parse(execFileSync(java, ['-cp', classpath, 'net.tina.mobile.NativeEffectJournalWire', ...args],
    { encoding: 'utf8', timeout: 30000 }));
  const dir = mkdtempSync(join(tmpdir(), 'coodock-wire-'));
  const world = new TinaMobileWorld({ botDir: dir, dataDir: dir, cfg: { host: '127.0.0.1', port: 0, tokenSecret: 'fixture' },
    secret: () => 'synthetic' });
  const archived = [];
  try {
    await world.start({
      store: { range: ({ senderKey }) => archived.filter(item => item.senderKey === senderKey), latestCursor: () => archived.length },
      pushEvent: (event, options) => {
        assert.equal(options.deliver, false);
        archived.push(event);
        return { cursor: archived.length };
      },
    });
    const post = async (name, payload) => {
      const url = `http://127.0.0.1:${world.address().port}/v1/native/${name}`;
      const res = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      return res.json();
    };
    const acks = [];
    for (const { operation_id, path, args, result, envelope } of run()) {
      const target = { operation_id, device_id: 'phone' };
      await post('request', { ...target, path, args, world_id: 'fixture' });
      const batch = await post('poll', { device_id: 'phone' });
      assert.equal(batch.native_effects, true);
      assert.equal(batch.operations[0].operation_id, operation_id);
      assert.equal((await post('result', { ...target, result })).outcome, 'pending');
      acks.push(await post('effect', envelope));
      assert.deepEqual(await post('effect', envelope), acks.at(-1));
    }
    assert.deepEqual(acks.map(item => item.outcome), ['succeeded', 'failed', 'failed']);
    run(JSON.stringify(acks));
    while (world.pending) await world.pending;
    assert.deepEqual(archived.map(item => item.meta.receipt_kind), ['result', 'effect', 'result', 'effect', 'result', 'effect']);
    console.log('Native wire OK · JVM ↔ HTTP · completed, playback error, stopped · six archived observations');
  } finally {
    try { await world.stop(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
