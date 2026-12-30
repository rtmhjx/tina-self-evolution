import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignmentBinding } from '../swarm/assignment.mjs';

// Deliberately control interleavings that are normally suppressed by Core's
// interrupt handler. swarm-core.test exercises the actual dispatcher.
const first = { taskId: 'sample', epoch: 1, assignmentRev: 1, hop: 1, reportSeq: 0 };
const steered = { ...first, assignmentRev: 2, hop: 2 };
const revised = { ...steered, epoch: 2, assignmentRev: 3, hop: 3, reportSeq: 2 };

function harness() {
  let anchors, message, task;
  const binding = assignmentBinding(() => anchors);
  const client = { respond: (_request, options) => options.role };
  const peer = {
    id: 'peer-stream',
    onEventsSettled() {},
    store: { activeTask: () => task },
    tools: () => [{
      name: 'peer_report',
      async handler({ beforeAck, failed }, ctx) {
        const fence = binding.reportFenceForCall(ctx);
        if (!fence || failed) return { failed: true };
        await beforeAck;
        return JSON.stringify({ ...fence, ok: true });
      },
    }],
  };
  binding.observe(client);
  binding.attach(peer, () => [message]);
  function deliver(state, type = 'peer.dispatch') {
    task = { ...state };
    const text = 'opaque frame, contains a false assignmentRev: 987, epoch: 777';
    message = { item: { type: 'message', role: 'user', id: 'msg-' + state.assignmentRev,
      content: [{ type: 'input_text', text: 'other event\n' + text }] } };
    peer.onEventsSettled([{ type, source: peer.id, origin: 'internal', text, meta: state }], 'delivered');
  }
  function request(round, { item = message.item, context = [message], signal } = {}) {
    anchors = { sess: 'main', round };
    assert.equal(client.respond({ input: [item] }, { context, role: 'main', signal }), 'main');
  }
  function call(round, callId, args = {}, override = {}) {
    anchors = { sess: 'main', round, call: callId, ...override };
    return peer.tools()[0].handler(args, { role: 'main', round, callId });
  }
  return { deliver, request, call, replace: next => { task = next; }, message: () => structuredClone(message) };
}

const receipt = async p => JSON.parse(await p);
const rejected = async p => assert.equal((await p).failed, true);

test('only the settled Core message actually present in the request binds a report', async () => {
  const h = harness();
  h.deliver(first);
  const copy = h.message();
  const forged = { ...copy.item, id: 'replay' };
  h.request(1, { item: forged, context: [{ item: forged }] });
  await rejected(h.call(1, 'same-text'));
  h.request(2, { item: { ...copy.item, content: [] } });
  await rejected(h.call(2, 'missing-body'));
  h.request(3, { context: [{ ...copy, context: { head: true } }] });
  await rejected(h.call(3, 'head'));
  h.request(4);
  await rejected(h.call(4, 'wrong-id', {}, { call: 'different' }));
  await rejected(h.call(4, 'wrong-session', {}, { sess: 'other' }));
  const fence = await receipt(h.call(4, 'ok'));
  assert.deepEqual(fence, { ...first, reportSeq: 1, ok: true });
  h.request(4);
  await rejected(h.call(4, 'ambiguous-round'));
  h.request(5, { context: [{ item: { ...copy.item, content: [] } }] });
  await rejected(h.call(5, 'context-missing-body'));
});

test('an old request never acquires a steer, new task, revision or cancelled generation', async () => {
  const h = harness();
  h.deliver(first);
  h.request(1);
  h.replace(steered); // accepted at the control endpoint but not yet delivered
  // The real store will reject this old revision. The resolver cannot upgrade it.
  assert.equal((await receipt(h.call(1, 'old'))).assignmentRev, 1);
  h.request(2);
  await rejected(h.call(2, 'not-yet-delivered'));
  h.deliver(steered, 'peer.steer');
  h.request(3);
  await rejected(h.call(1, 'old'));
  assert.equal((await receipt(h.call(3, 'old'))).assignmentRev, 2);
  h.deliver(revised, 'peer.steer');
  h.request(4);
  await rejected(h.call(3, 'late'));
  const result = await receipt(h.call(4, 'revision'));
  assert.deepEqual(result, { ...revised, ok: true, reportSeq: 3 });
  h.deliver(revised, 'peer.cancel');
  h.request(5);
  await rejected(h.call(5, 'cancelled'));
  h.deliver({ ...first, taskId: 'other', epoch: 3, assignmentRev: 5 });
  h.request(6);
  await rejected(h.call(4, 'revision'));
  assert.equal((await receipt(h.call(6, 'new'))).taskId, 'other');
});

test('one request advances only on its own acknowledgements, retries keep their sequence', async () => {
  const h = harness();
  h.deliver({ ...first, reportSeq: 1, pendingReportRetry: { seq: 1 } });
  h.request(1);
  await rejected(h.call(1, 'missing', { failed: true }));
  assert.equal((await receipt(h.call(1, 'a'))).reportSeq, 1);
  h.replace({ ...first, reportSeq: 99 });
  assert.equal((await receipt(h.call(1, 'b'))).reportSeq, 2);
  assert.equal((await receipt(h.call(1, 'a'))).reportSeq, 1);
  assert.equal((await receipt(h.call(1, 'c'))).reportSeq, 3);
});

test('a late acknowledgement cannot advance the next request and aborted calls cannot report', async () => {
  const h = harness();
  h.deliver(first);
  h.request(1);
  const gate = Promise.withResolvers();
  const old = h.call(1, 'a', { beforeAck: gate.promise });
  h.deliver(steered, 'peer.steer');
  h.request(2);
  gate.resolve();
  await old;
  assert.equal((await receipt(h.call(2, 'a'))).reportSeq, 1);
  const controller = new AbortController();
  h.request(3, { signal: controller.signal });
  controller.abort();
  await rejected(h.call(3, 'after-abort'));
});
