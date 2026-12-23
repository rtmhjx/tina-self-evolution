import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DynamicWorldManager } from '../src/manager.mjs';
import { createSubprocessWorldFactory } from '../src/subprocess-host.mjs';
import { createWorld, HotWorldChangeWorld } from '../src/world.mjs';

function makeStore(initialCursor = 0) {
  let cursor = initialCursor;
  const calls = [];
  const store = {
    latestCursor(...args) {
      calls.push({ method: 'latestCursor', args });
      return cursor;
    },
    get(...args) {
      calls.push({ method: 'get', args });
      return { cursor: args[0], type: 'test' };
    },
    range(...args) {
      calls.push({ method: 'range', args });
      return [{ cursor: 1, type: 'range' }];
    },
    around(...args) {
      calls.push({ method: 'around', args });
      return [{ cursor: 2, type: 'around' }];
    },
    grep(...args) {
      calls.push({ method: 'grep', args });
      return [{ cursor: 3, type: 'grep' }];
    },
    append() {
      throw new Error('append must never be exposed');
    },
  };
  return { store, calls, setCursor: (value) => { cursor = value; } };
}

test('DynamicWorldManager exposes frozen read-only host.store and fences it after unmount', async () => {
  const { store, calls } = makeStore(7);
  const intercepted = [];
  let capturedHost = null;
  const mgr = new DynamicWorldManager({
    getStore: () => store,
    onLifecycle: (evt) => {
      if (evt.kind === 'callback-intercepted') intercepted.push(evt);
    },
  });
  mgr.register({
    id: 'store-world',
    create: () => ({
      id: 'store-world',
      envPromptVars: () => ({}),
      tools: () => [{
        name: 'store_ping',
        description: 'Ping.',
        parameters: { type: 'object', properties: {} },
        handler: async () => 'ok',
      }],
      async start(host) { capturedHost = host; },
      async stop() {},
    }),
  });

  await mgr.mount('store-world');
  assert.ok(capturedHost);
  assert.equal(Object.isFrozen(capturedHost.store), true);
  assert.equal(capturedHost.store.append, undefined);
  assert.deepEqual(Object.keys(capturedHost.store).sort(), ['around', 'get', 'grep', 'latestCursor', 'range']);
  assert.equal(capturedHost.store.latestCursor(), 7);
  assert.deepEqual(capturedHost.store.get(7), { cursor: 7, type: 'test' });
  assert.deepEqual(capturedHost.store.range({ from: 0, to: 5 }), [{ cursor: 1, type: 'range' }]);
  assert.deepEqual(capturedHost.store.around(7, 2, 3), [{ cursor: 2, type: 'around' }]);
  assert.deepEqual(capturedHost.store.grep({ pattern: 'x' }), [{ cursor: 3, type: 'grep' }]);
  assert.deepEqual(calls.map((entry) => entry.method), ['latestCursor', 'get', 'range', 'around', 'grep']);

  const beforeUnmount = mgr.getMetrics().interceptedCallbacks;
  await mgr.unmount('store-world');
  assert.equal(capturedHost.store.latestCursor(), 0);
  assert.equal(capturedHost.store.get(3), undefined);
  assert.deepEqual(capturedHost.store.range({}), []);
  assert.deepEqual(capturedHost.store.around(3, 1, 1), []);
  assert.deepEqual(capturedHost.store.grep({}), []);
  assert.equal(mgr.getMetrics().interceptedCallbacks, beforeUnmount + 5);
  assert.deepEqual(intercepted.map((evt) => evt.callback), [
    'store.latestCursor',
    'store.get',
    'store.range',
    'store.around',
    'store.grep',
  ]);
  assert.equal(calls.length, 5, 'inactive proxy must not delegate to host store');
  await mgr.dispose();
});

test('DynamicWorldManager accepts a static store object for getStore or store option', async () => {
  for (const option of ['getStore', 'store']) {
    const { store } = makeStore(9);
    let capturedHost = null;
    const mgr = new DynamicWorldManager({ [option]: store });
    mgr.register({
      id: `static-${option}`,
      create: () => ({
        id: `static-${option}`,
        envPromptVars: () => ({}),
        tools: () => [],
        async start(host) { capturedHost = host; },
        async stop() {},
      }),
    });
    await mgr.mount(`static-${option}`);
    assert.equal(capturedHost.store.latestCursor(), 9);
    await mgr.unmount(`static-${option}`);
  }
});

test('HotWorldChangeWorld wires host.store through start -> mount -> call -> unmount', async () => {
  const { store, setCursor } = makeStore(5);
  const dir = mkdtempSync(join(tmpdir(), 'dw-hot-store-'));
  const host = {
    store,
    pushEvent: async (event) => event,
    reportUsage: () => {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  let world = null;
  try {
    const startSnapshots = [];
    world = createWorld(host, {
      enabled: true,
      dataDir: dir,
      botDir: dir,
      repoRoot: dir,
      defaultTtlMs: 10_000,
      registry: [{
        id: 'store-child',
        label: 'Store Child',
        create: () => {
          let childHost = null;
          return {
            id: 'store-child',
            envPromptVars: () => ({}),
            tools: () => [{
              name: 'store_probe',
              description: 'Probe host store.',
              parameters: { type: 'object', properties: {} },
              handler: async () => JSON.stringify({
                cursor: childHost.store.latestCursor(),
                get: childHost.store.get(2),
                range: childHost.store.range({ from: 0, to: 2 }),
                around: childHost.store.around(2, 1, 1),
                grep: childHost.store.grep({ pattern: 'x' }),
                frozen: Object.isFrozen(childHost.store),
                hasAppend: childHost.store.append !== undefined,
              }),
            }],
            async start(hostArg) {
              childHost = hostArg;
              startSnapshots.push({
                cursor: childHost.store.latestCursor(),
                get: childHost.store.get(1),
                range: childHost.store.range({}),
                around: childHost.store.around(1, 0, 0),
                grep: childHost.store.grep({}),
                frozen: Object.isFrozen(childHost.store),
                hasAppend: childHost.store.append !== undefined,
              });
            },
            async stop() {},
          };
        },
      }],
    });

    assert.ok(world instanceof HotWorldChangeWorld);
    await world.start(host);
    const [op] = world.tools();
    const mounted = JSON.parse(await op.handler({ action: 'mount', id: 'store-child' }));
    assert.equal(mounted.ok, true);
    assert.equal(startSnapshots.length, 1);
    assert.equal(startSnapshots[0].cursor, 5);
    assert.deepEqual(startSnapshots[0].get, { cursor: 1, type: 'test' });
    assert.deepEqual(startSnapshots[0].range, [{ cursor: 1, type: 'range' }]);
    assert.deepEqual(startSnapshots[0].around, [{ cursor: 2, type: 'around' }]);
    assert.deepEqual(startSnapshots[0].grep, [{ cursor: 3, type: 'grep' }]);
    assert.equal(startSnapshots[0].frozen, true);
    assert.equal(startSnapshots[0].hasAppend, false);

    setCursor(8);
    const called = JSON.parse(await op.handler({ action: 'call', id: 'store-child', tool: 'store_probe', args: {} }));
    assert.equal(called.ok, true);
    const payload = JSON.parse(called.output);
    assert.equal(payload.cursor, 8);
    assert.deepEqual(payload.get, { cursor: 2, type: 'test' });
    assert.equal(payload.frozen, true);
    assert.equal(payload.hasAppend, false);

    const unmounted = JSON.parse(await op.handler({ action: 'unmount', id: 'store-child' }));
    assert.equal(unmounted.ok, true);
    assert.equal(unmounted.unmounted, true);
  } finally {
    await world?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const FIXTURE_WORLD = `
export default {
  id: 'store-fixture',
  label: 'Store Fixture',
  defaults: () => ({ enabled: false }),
  create() {
    let hostRef = null;
    let startSnapshot = null;
    const probe = (phase) => {
      const store = hostRef.store;
      return {
        phase,
        cursor: store.latestCursor(),
        get: store.get(1) ?? null,
        range: store.range({ from: 0, to: 2 }),
        around: store.around(1, 1, 1),
        grep: store.grep({ pattern: 'x' }),
        frozen: Object.isFrozen(store),
        appendType: typeof store.append,
        start: startSnapshot,
      };
    };
    return {
      id: 'store-fixture',
      envPromptVars: () => ({}),
      tools: () => [
        {
          name: 'store_probe',
          description: 'Probe host store.',
          tags: ['read'],
          parameters: { type: 'object', properties: {} },
          handler: async (args) => JSON.stringify(probe(args.phase || 'call')),
        },
        {
          name: 'store_push_and_wait',
          description: 'Push an event and wait for synced cursor.',
          tags: ['act'],
          parameters: { type: 'object', properties: {} },
          handler: async () => {
            const before = hostRef.store.latestCursor();
            await hostRef.pushEvent({ type: 'fixture.bump', text: 'bump' });
            const deadline = Date.now() + 1000;
            while (hostRef.store.latestCursor() === before && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            return JSON.stringify({ before, after: hostRef.store.latestCursor() });
          },
        },
      ],
      async start(host) {
        hostRef = host;
        startSnapshot = probe('start');
      },
      async stop() {},
    };
  },
};
`;

for (const transport of ['ipc', 'stdio']) {
  test(`subprocess host/worker (${transport}) syncs read-only host.store cursor`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `dw-host-store-${transport}-`));
    const worldFile = join(dir, 'fixture-store-world.mjs');
    writeFileSync(worldFile, FIXTURE_WORLD, 'utf8');
    const { store, setCursor } = makeStore(7);
    const events = [];
    const mgr = new DynamicWorldManager({
      getStore: () => store,
      onEvent: (event) => {
        events.push(event);
        setCursor(store.latestCursor() + 1);
      },
    });
    mgr.register(createSubprocessWorldFactory({
      id: 'store-fixture',
      label: 'Store Fixture',
      modulePath: worldFile,
      transport,
    }));

    try {
      const receipt = await mgr.mount('store-fixture');
      assert.equal(receipt.id, 'store-fixture');
      const call = async (tool, args = {}) => JSON.parse(
        await mgr.callTool(tool, args, { worldId: 'store-fixture' }),
      );

      let result = await call('store_probe', { phase: 'mount' });
      assert.equal(result.phase, 'mount');
      assert.equal(result.cursor, 7);
      assert.equal(result.start.cursor, 7);
      assert.equal(result.start.frozen, true);
      assert.equal(result.start.appendType, 'undefined');
      assert.equal(result.get, null);
      assert.deepEqual(result.range, []);
      assert.deepEqual(result.around, []);
      assert.deepEqual(result.grep, []);
      assert.equal(result.frozen, true);
      assert.equal(result.appendType, 'undefined');

      setCursor(12);
      result = await call('store_probe', { phase: 'after-external-advance' });
      assert.equal(result.cursor, 12);

      const pushed = await call('store_push_and_wait');
      assert.equal(pushed.before, 12);
      assert.equal(pushed.after, 13);
      assert.equal(events.length, 1);

      result = await call('store_probe', { phase: 'after-push' });
      assert.equal(result.cursor, 13);

      const unmounted = await mgr.unmount('store-fixture');
      assert.equal(unmounted.unmounted, true);
    } finally {
      await mgr.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
