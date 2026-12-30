import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DynamicWorldManager } from '../src/manager.mjs';
import { createSubprocessWorldFactory } from '../src/subprocess-host.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2_000, stepMs = 10) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return (await predicate()) === true;
}

function createPlainWorldFactory(id, { ttlMs = undefined, isBusy } = {}) {
  return {
    id,
    label: `Plain ${id}`,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    create() {
      return {
        id,
        envPromptVars: () => ({}),
        ...(isBusy ? { isBusy } : {}),
        tools: () => [{
          name: 'plain_ping',
          description: 'Return ok.',
          parameters: { type: 'object', properties: {} },
          handler: async () => JSON.stringify({ ok: true }),
        }],
        async start() {},
        async stop() {},
      };
    },
  };
}

test('mount hold suspends idle TTL reclaim and status reports held / holdRemainingMs', async (t) => {
  const mgr = new DynamicWorldManager({ defaultTtlMs: 30 });
  t.after(() => mgr.dispose());
  mgr.register(createPlainWorldFactory('hold-world'));

  const mounted = await mgr.mount('hold-world', { ttlMs: 30, hold: true, holdMaxMs: 5_000 });
  assert.equal(mounted.held, true);
  assert.ok(mounted.holdExpiresAt > Date.now());

  const [entry] = mgr.listMounted();
  assert.equal(entry.held, true);
  assert.equal(entry.remainingMs, null);
  assert.ok(entry.holdRemainingMs > 0 && entry.holdRemainingMs <= 5_000);

  await sleep(90);
  assert.equal(mgr.isMounted('hold-world'), true, 'hold must suspend idle TTL reclaim');

  const status = JSON.parse(await mgr.createOperatorBridgeTool().handler({ action: 'status' }));
  assert.equal(status.mounted[0].held, true);
  assert.ok(status.mounted[0].holdRemainingMs > 0);

  // Explicit hold:false releases the lease and resumes the normal TTL countdown.
  await mgr.mount('hold-world', { hold: false });
  assert.equal(mgr.listMounted()[0].held, false);
  assert.equal(await waitFor(() => !mgr.isMounted('hold-world')), true);
});

test('holdMaxMs cap releases the hold and falls back to normal TTL reclaim', async (t) => {
  const mgr = new DynamicWorldManager({ defaultTtlMs: 25 });
  t.after(() => mgr.dispose());
  mgr.register(createPlainWorldFactory('cap-world'));

  await mgr.mount('cap-world', { ttlMs: 25, hold: true, holdMaxMs: 40 });
  await sleep(25);
  assert.equal(mgr.isMounted('cap-world'), true, 'still inside the hold window');
  assert.equal(await waitFor(() => !mgr.isMounted('cap-world'), 3_000), true);
  assert.equal(mgr.getMetrics().ttlReclaimedCount, 1);
});

test('sweepExpired honours hold with a manual clock and degrades to normal TTL at holdMaxMs', async () => {
  let nowMs = 1_000;
  const mgr = new DynamicWorldManager({ defaultTtlMs: 50, now: () => nowMs });
  mgr.register(createPlainWorldFactory('sweep-hold-world'));

  await mgr.mount('sweep-hold-world', { ttlMs: 50, hold: true, holdMaxMs: 100 });
  nowMs = 1_090;
  assert.equal((await mgr.sweepExpired()).length, 0);
  assert.equal(mgr.listMounted()[0].held, true);

  nowMs = 1_101; // past holdExpiresAt: hold drops, normal TTL re-armed from now
  await mgr.sweepExpired();
  assert.equal(mgr.listMounted()[0].held, false);
  assert.equal(mgr.listMounted()[0].expiresAt, 1_151);

  nowMs = 1_120;
  assert.equal((await mgr.sweepExpired()).length, 0);
  nowMs = 1_152;
  const swept = await mgr.sweepExpired();
  assert.equal(swept.some((r) => r.id === 'sweep-hold-world' && r.unmounted === true), true);
  assert.equal(mgr.isMounted('sweep-hold-world'), false);
  await mgr.dispose();
});

test('unmount(force:true) still force-unmounts a held world', async (t) => {
  const mgr = new DynamicWorldManager({ defaultTtlMs: 30 });
  t.after(() => mgr.dispose());
  mgr.register(createPlainWorldFactory('force-world'));

  await mgr.mount('force-world', { hold: true, holdMaxMs: 60_000 });
  const res = await mgr.unmount('force-world', { force: true });
  assert.equal(res.unmounted, true);
  assert.equal(mgr.isMounted('force-world'), false);
});

test('child host.setBusy() suspends TTL until the terminal release, then normal TTL reclaim resumes', async (t) => {
  const mgr = new DynamicWorldManager({ defaultTtlMs: 30 });
  t.after(() => mgr.dispose());
  let hostRef = null;
  mgr.register({
    id: 'busy-world',
    label: 'Busy World',
    create() {
      return {
        id: 'busy-world',
        envPromptVars: () => ({}),
        tools: () => [{
          name: 'busy_ping',
          description: 'Return ok.',
          parameters: { type: 'object', properties: {} },
          handler: async () => JSON.stringify({ ok: true }),
        }],
        async start(host) { hostRef = host; },
        async stop() { hostRef = null; },
      };
    },
  });

  await mgr.mount('busy-world', { ttlMs: 30 });
  assert.equal(typeof hostRef.setBusy, 'function');
  hostRef.setBusy(true);
  assert.equal(mgr.listMounted()[0].busy, true);
  await sleep(90);
  assert.equal(mgr.isMounted('busy-world'), true, 'busy lease must suspend idle TTL reclaim');

  const status = JSON.parse(await mgr.createOperatorBridgeTool().handler({ action: 'status' }));
  assert.equal(status.mounted[0].busy, true);

  hostRef.setBusy(false);
  assert.equal(mgr.listMounted()[0].busy, false);
  assert.equal(await waitFor(() => !mgr.isMounted('busy-world')), true);
});

test('optional instance.isBusy() hook suspends TTL and resumes after it flips back to false', async (t) => {
  let busy = false;
  const mgr = new DynamicWorldManager({ defaultTtlMs: 30, busyPollMs: 25 });
  t.after(() => mgr.dispose());
  mgr.register(createPlainWorldFactory('hook-busy-world', { isBusy: () => busy }));

  await mgr.mount('hook-busy-world', { ttlMs: 30 });
  busy = true;
  await sleep(90);
  assert.equal(mgr.isMounted('hook-busy-world'), true, 'isBusy() hook must suspend idle TTL reclaim');
  assert.equal(mgr.listMounted()[0].busy, true);

  busy = false;
  assert.equal(await waitFor(() => !mgr.isMounted('hook-busy-world'), 3_000), true);
});

test('IPC subprocess worker/busy notifications pass through and auto-resume TTL after release', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-hold-ipc-'));
  const worldFile = join(dir, 'ipc-busy-world.mjs');
  writeFileSync(worldFile, `
    export default {
      id: 'ipc-busy-world',
      label: 'IPC Busy World',
      defaults: () => ({ enabled: false }),
      create() {
        let hostRef = null;
        return {
          id: 'ipc-busy-world',
          envPromptVars: () => ({}),
          tools: () => [{
            name: 'busy_ctl',
            description: 'Toggle the active-session lease.',
            parameters: { type: 'object', properties: { busy: { type: 'boolean' } } },
            handler: async (args) => {
              hostRef?.setBusy(args.busy === true);
              return JSON.stringify({ ok: true, busy: args.busy === true });
            },
          }],
          async start(host) { hostRef = host; },
          async stop() { hostRef = null; },
        };
      },
    };
  `, 'utf8');

  const mgr = new DynamicWorldManager({ defaultTtlMs: 40, busyPollMs: 40 });
  mgr.register(createSubprocessWorldFactory({ id: 'ipc-busy-world', modulePath: worldFile, transport: 'ipc' }));

  try {
    await mgr.mount('ipc-busy-world', { ttlMs: 40 });
    await mgr.callTool('busy_ctl', { busy: true }, { worldId: 'ipc-busy-world' });
    assert.equal(mgr.listMounted()[0].busy, true, 'busy is visible before the next TTL probe');
    await sleep(110);
    assert.equal(mgr.isMounted('ipc-busy-world'), true, 'IPC busy notification must suspend idle TTL reclaim');

    const status = JSON.parse(await mgr.createOperatorBridgeTool().handler({ action: 'status' }));
    assert.equal(status.mounted[0].busy, true);

    await mgr.callTool('busy_ctl', { busy: false }, { worldId: 'ipc-busy-world' });
    assert.equal(mgr.listMounted()[0].busy, false);
    assert.equal(await waitFor(() => !mgr.isMounted('ipc-busy-world'), 3_000), true, 'TTL must resume after busy release');
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exec releases only its own reference and an explicit false ends a hold even when a duration is present', async t => {
  const manager = new DynamicWorldManager();
  t.after(() => manager.dispose());
  const id = 'retained-world';
  manager.register(createPlainWorldFactory(id));
  const bridge = manager.createOperatorBridgeTool();
  const invoke = async args => JSON.parse(await bridge.handler({ id, ...args }));
  const first = await invoke({ action: 'mount', hold: true, holdMaxMs: 60_000 });
  assert.equal(first.held, true);
  assert.ok(first.holdExpiresAt);
  const once = await invoke({ action: 'exec', tool: 'plain_ping' });
  assert.equal(once.autoUnmounted, false);
  const [retained] = (await invoke({ action: 'status' })).mounted;
  assert.equal(retained.refCount, 1);
  assert.equal(retained.held, true);
  const release = await invoke({ action: 'mount', hold: false, holdMaxMs: 60_000 });
  assert.equal(release.held, false);
  assert.ok(release.expiresAt);
  const call = await invoke({ action: 'call', tool: 'plain_ping', ttlMs: 17_500 });
  assert.equal(call.outcome, 'succeeded');
  assert.equal((await invoke({ action: 'status' })).mounted[0].ttlMs, 17_500);
  assert.equal((await invoke({ action: 'unmount' })).reason, 'still_referenced');
  assert.equal((await invoke({ action: 'unmount' })).unmounted, true);
});

test('a late busy probe cannot reclaim a new generation or a renewed hold', async t => {
  for (const replace of [false, true]) {
    const id = 'slow-probe';
    const probe = Promise.withResolvers();
    const started = Promise.withResolvers();
    let now = 1_000;
    let defer = false;
    const manager = new DynamicWorldManager({ now: () => now });
    t.after(() => manager.dispose());
    manager.register(createPlainWorldFactory(id, {
      isBusy() {
        if (!defer) return false;
        started.resolve();
        return probe.promise;
      },
    }));
    await manager.mount(id, { ttlMs: 60_000 });
    now += 60_001;
    defer = true;
    const sweep = manager.sweepExpired();
    await started.promise;
    defer = false;
    if (replace) await manager.unmount(id, { force: true });
    const current = await manager.mount(id, { hold: true, holdMaxMs: 120_000 });
    probe.resolve(false);
    assert.deepEqual(await sweep, []);
    assert.equal(manager.listMounted()[0].mountSeq, current.mountSeq);
    assert.equal(manager.listMounted()[0].held, true);
    assert.equal(manager.getMetrics().ttlReclaimedCount, 0);
  }
});
