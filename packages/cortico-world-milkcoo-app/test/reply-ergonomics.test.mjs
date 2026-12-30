import { test } from 'node:test';
import { createServer } from 'node:http';
import { MobileStore } from '../src/store.mjs';
import { localSpeech } from '../src/auto-tts.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TinaMobileWorld, toolSchemas } from '../src/world.mjs';
import { dockTool } from './dock-tool-fixture.mjs';

function makeHost() {
  const events = [];
  return {
    events,
    store: {
      latestCursor: () => events.at(-1)?.cursor ?? 0,
      range: q => events.filter(e =>
        (q.source === undefined || e.source === q.source)
        && (q.senderKey === undefined || e.senderKey === q.senderKey)),
    },
    blob: handle => handle === 'mem:img-1'
      ? { mime: 'image/png', bytes: Buffer.from('png-bytes'), name: 'snap.png' }
      : null,
    async pushEvent(event) {
      const saved = { ...event, cursor: events.length + 1 };
      events.push(saved);
      return saved;
    },
  };
}

async function setupWorld(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coodock-ergo-'));
  const host = makeHost();
  const world = new TinaMobileWorld({
    cfg: { host: '127.0.0.1', port: 0, tokenSecret: 'TEST', interruptOnUserMessage: false },
    dataDir: dir,
    botDir: dir,
    secret: () => 'test-secret-token',
  });
  await world.start(host);
  t.after(async () => {
    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { world, host };
}

test('coodock_use advertises actions once and keeps optional legacy fields in reply help', async t => {
  const { world } = await setupWorld(t);
  const [{ description, parameters }] = toolSchemas;
  assert.match(description, /device_id/);
  assert.match(description, /\[in_reply_to\]/);
  assert.doesNotMatch(description, /pet_actions|devices\/status\/screen\/camera/);
  for (const action of ['devices', 'status', 'screen', 'camera']) assert.ok(parameters.properties.action.enum.includes(action));
  const help = await world.tools()[0].handler({ action: 'help', argsJson: '{"action":"reply"}' });
  for (const { parameters } of JSON.parse(help).variants) {
    assert.ok(parameters.required.includes('device_id'));
    assert.ok(!parameters.required.includes('in_reply_to'));
    if (parameters.required.includes('text')) assert.match(parameters.properties.pet_actions.description, /ignored/);
    else assert.equal(parameters.properties.pet_actions, undefined);
  }
});

test('actionArgs failure reports field-level detail for unexpected, missing, and mistyped keys', async t => {
  const { world } = await setupWorld(t);
  const useDock = world.tools()[0].handler;

  const unexpected = await useDock({
    action: 'status',
    argsJson: JSON.stringify({ device_id: 'phone-a', bogus_flag: true }),
  }, { role: 'tina', callId: 'c-bad-1' });
  assert.equal(unexpected.failed, true);
  const uBody = JSON.parse(unexpected.text);
  assert.equal(uBody.ok, false);
  assert.equal(uBody.error, 'INVALID_COODOCK_ACTION_ARGS');
  assert.match(uBody.detail, /unexpected key: bogus_flag/);
  assert.match(uBody.detail, /allowed: device_id/);

  const missing = await useDock({
    action: 'reply',
    argsJson: JSON.stringify({ text: 'hello' }),
  }, { role: 'tina', callId: 'c-bad-2' });
  assert.equal(missing.failed, true);
  const mBody = JSON.parse(missing.text);
  assert.equal(mBody.error, 'INVALID_COODOCK_ACTION_ARGS');
  assert.match(mBody.detail, /missing required key: device_id/);

  const badActions = await useDock({
    action: 'reply',
    argsJson: JSON.stringify({ device_id: 'phone-a', text: 'hi', pet_actions: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }),
  }, { role: 'tina', callId: 'c-bad-3' });
  assert.equal(badActions.failed, true);
  const aBody = JSON.parse(badActions.text);
  assert.equal(aBody.error, 'INVALID_COODOCK_ACTION_ARGS');
  assert.match(aBody.detail, /invalid key: pet_actions \(max 6 items\)/);
});

test('W-783 #5: coodock_use accepts flat business parameters, recovers raw control newlines inside argsJson strings, and attaches detail on errors', async t => {
  const { world } = await setupWorld(t);
  const useDock = world.tools()[0].handler;

  // Only the action is required for a parameterless call.
  assert.deepEqual(toolSchemas[0].parameters.required, ['action']);

  world.store.insert({ id: 'u-10', device_id: 'phone-a', text: '在吗', created_at: '2026-12-23T10:00:00Z' }, 'user_message');

  // 1) Positive: flat reply without argsJson passes straight through to reply validation & store
  const flatReplyRaw = await useDock({
    action: 'reply',
    device_id: 'phone-a',
    in_reply_to: 'u-10',
    text: '扁平参数直通第一段\n第二段',
  }, { role: 'tina', callId: 'w783-flat-reply-1' });
  assert.equal(typeof flatReplyRaw, 'string');
  const flatReply = JSON.parse(flatReplyRaw);
  assert.equal(flatReply.state, 'queued_for_phone');
  assert.equal(world.store.get(flatReply.id).in_reply_to, 'u-10');
  assert.equal(world.store.get(flatReply.id).text, '扁平参数直通第一段\n第二段');

  // Flat media reply and flat status check also work
  const flatMedia = JSON.parse(await useDock({
    action: 'reply',
    device_id: 'phone-a',
    handle: 'mem:img-1',
    text: '扁平发图',
  }, { role: 'tina', callId: 'w783-flat-media-1' }));
  assert.equal(flatMedia.state, 'queued_for_phone');

  const flatStatus = JSON.parse(await useDock({
    action: 'status',
    device_id: 'phone-a',
  }, { role: 'tina', callId: 'w783-flat-status-1' }));
  assert.equal(typeof flatStatus, 'object');

  // 2) Positive: argsJson with unescaped literal 0x0A / 0x0D / 0x09 inside string literals (plus escaped quotes & backslashes & outer whitespace)
  const rawMultilineJson = '{\n  "device_id": "phone-a",\n  "in_reply_to": "u-10",\n  "text": "第一行带\\"引号\\"和路径C:\\\\temp\n\n第二行CRLF\r\n第三行\t带Tab"\n}';
  assert.throws(() => JSON.parse(rawMultilineJson), SyntaxError);
  const recoveredRaw = await useDock({
    action: 'reply',
    argsJson: rawMultilineJson,
  }, { role: 'tina', callId: 'w783-raw-newline-1' });
  assert.equal(typeof recoveredRaw, 'string');
  const recovered = JSON.parse(recoveredRaw);
  assert.equal(recovered.state, 'queued_for_phone');
  assert.equal(
    world.store.get(recovered.id).text,
    '第一行带"引号"和路径C:\\temp\n\n第二行CRLF\r\n第三行\t带Tab',
  );

  // 3) Negative: missing argsJson AND zero flat fields -> INVALID_COODOCK_INPUT with detail
  const missingBoth = await useDock({ action: 'reply' }, { role: 'tina', callId: 'w783-neg-1' });
  assert.equal(missingBoth.failed, true);
  const missingBothBody = JSON.parse(missingBoth.text);
  assert.equal(missingBothBody.error, 'INVALID_COODOCK_INPUT');
  assert.match(missingBothBody.detail, /Missing argsJson/);

  // 4) Negative: mixing argsJson with top-level flat keys -> INVALID_COODOCK_INPUT with detail
  const mixed = await useDock({
    action: 'reply',
    argsJson: JSON.stringify({ device_id: 'phone-a', text: 'a' }),
    text: 'b',
  }, { role: 'tina', callId: 'w783-neg-2' });
  assert.equal(mixed.failed, true);
  const mixedBody = JSON.parse(mixed.text);
  assert.equal(mixedBody.error, 'INVALID_COODOCK_INPUT');
  assert.match(mixedBody.detail, /Do not mix argsJson with top-level keys/);

  // 5) Negative: flat fields with wrong key name (e.g. content instead of text) -> INVALID_COODOCK_ACTION_ARGS with field-level detail
  const wrongFlatKey = await useDock({
    action: 'reply',
    device_id: 'phone-a',
    content: '误传 content',
  }, { role: 'tina', callId: 'w783-neg-3' });
  assert.equal(wrongFlatKey.failed, true);
  const wrongFlatBody = JSON.parse(wrongFlatKey.text);
  assert.equal(wrongFlatBody.error, 'INVALID_COODOCK_ACTION_ARGS');
  assert.match(wrongFlatBody.detail, /missing required key: text/);

  // 6) Negative: genuinely malformed JSON (even after control-char escape) -> INVALID_COODOCK_ARGS_JSON with detail
  const brokenJson = await useDock({
    action: 'reply',
    argsJson: '{"device_id":"phone-a","text":"unterminated\n}',
  }, { role: 'tina', callId: 'w783-neg-4' });
  assert.equal(brokenJson.failed, true);
  const brokenBody = JSON.parse(brokenJson.text);
  assert.equal(brokenBody.error, 'INVALID_COODOCK_ARGS_JSON');
  assert.match(brokenBody.detail, /argsJson must be valid JSON/);

  // 7) Negative: unknown action & non-object input carry actionable detail
  const unknownAct = await useDock({ action: 'not_an_action', argsJson: '{}' }, { role: 'tina', callId: 'w783-neg-5' });
  assert.equal(unknownAct.failed, true);
  const unknownBody = JSON.parse(unknownAct.text);
  assert.equal(unknownBody.error, 'UNKNOWN_COODOCK_ACTION');
  assert.match(unknownBody.detail, /Unknown action "not_an_action"/);

  const nonObjInput = await useDock(null, { role: 'tina', callId: 'w783-neg-6' });
  assert.equal(nonObjInput.failed, true);
  assert.equal(JSON.parse(nonObjInput.text).error, 'INVALID_COODOCK_INPUT');
  assert.match(JSON.parse(nonObjInput.text).detail, /Expected \{ action, argsJson \}/);
});

test('W-1148: parameterless actions omit argsJson while argument-requiring actions return actionable INVALID_COODOCK_INPUT', async t => {
  const { world } = await setupWorld(t);
  const useDock = world.tools()[0].handler;

  // Parameterless read-only actions default args to {} without argsJson
  const devices = JSON.parse(await useDock({ action: 'devices' }, { role: 'tina', callId: 'w1148-devices' }));
  assert.ok(Array.isArray(devices.devices));

  const status = JSON.parse(await useDock({ action: 'status' }, { role: 'tina', callId: 'w1148-status' }));
  assert.equal(typeof status, 'object');
  assert.ok('listening' in status);

  const help = JSON.parse(await useDock({ action: 'help' }, { role: 'tina', callId: 'w1148-help' }));
  assert.ok(Array.isArray(help.actions));
  assert.ok(help.actions.includes('reply'));
  assert.ok(help.actions.includes('devices'));

  const stickers = await useDock({ action: 'stickers' }, { role: 'tina', callId: 'w1148-stickers' });
  assert.equal(typeof stickers, 'string');
  assert.match(stickers, /表情包库/);

  // screen and camera also accept omitted argsJson (reach SPECIFY_DEVICE instead of INVALID_COODOCK_INPUT)
  const screen = await useDock({ action: 'screen' }, { role: 'tina', callId: 'w1148-screen' });
  assert.equal(screen.failed, true);
  assert.equal(JSON.parse(screen.text).error, 'SPECIFY_DEVICE');

  const camera = await useDock({ action: 'camera' }, { role: 'tina', callId: 'w1148-camera' });
  assert.equal(camera.failed, true);
  assert.equal(JSON.parse(camera.text).error, 'SPECIFY_DEVICE');

  const roomRead = await useDock({ action: 'room_read' }, { role: 'tina', callId: 'read-room' });
  assert.notEqual(JSON.parse(roomRead.text).error, 'INVALID_COODOCK_INPUT');

  // Actions requiring arguments still fail fast with INVALID_COODOCK_INPUT + example
  for (const [action, expectedSnippet] of [
    ['reply', /device_id/],
    ['room_post', /text/],
  ]) {
    const res = await useDock({ action }, { role: 'tina', callId: `w1148-req-${action}` });
    assert.equal(res.failed, true);
    const body = JSON.parse(res.text);
    assert.equal(body.error, 'INVALID_COODOCK_INPUT');
    assert.match(body.detail, /Missing argsJson/);
    assert.match(body.detail, expectedSnippet);
    assert.match(body.detail, /help\/devices\/status\/screen\/camera\/stickers/);
  }

  // Mixing argsJson and top-level flat keys still fails with INVALID_COODOCK_INPUT
  const mixed = await useDock({
    action: 'status',
    argsJson: '{}',
    device_id: 'phone-a',
  }, { role: 'tina', callId: 'w1148-mixed' });
  assert.equal(mixed.failed, true);
  const mixedBody = JSON.parse(mixed.text);
  assert.equal(mixedBody.error, 'INVALID_COODOCK_INPUT');
  assert.match(mixedBody.detail, /Do not mix argsJson with top-level keys/);
});

// These checks exercise the SQLite and tool boundary without connecting a device.
function replies(t) {
  const world = new TinaMobileWorld({ botDir: 'fixture', cfg: {} });
  world.host = makeHost();
  world.store = new MobileStore(':memory:');
  t.after(() => world.store.close());
  const message = (id, device_id = 'a') => world.store.insert({
    id, device_id, text: 'question', created_at: new Date().toISOString(),
  }, 'user_message');
  const send = async (callId, input = {}) => {
    const result = await world.tools()[0].handler({ action: 'reply', device_id: 'a', text: 'answer', ...input },
      { role: 'main', callId });
    return JSON.parse(result.text ?? result);
  };
  return { world, store: world.store, message, send };
}

test('implicit replies skip discarded messages and retries keep their original recipient', async t => {
  const { store, message, send } = replies(t);
  message('first');
  message('hidden');
  message('other', 'b');
  store.settle('hidden', 'discarded');
  const saved = await send('implicit');
  assert.equal(store.get(saved.id).in_reply_to, 'first');
  store.settle('first', 'discarded');
  assert.equal((await send('empty')).error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.deepEqual(await send('implicit'), saved);
  const explicit = await send('explicit', { in_reply_to: 'hidden' });
  assert.equal(store.get(explicit.id).in_reply_to, 'hidden');
});

test('attachment retries preserve the handle and never claim synthesized speech', async t => {
  const { store, message, send } = replies(t);
  message('question');
  const input = { handle: 'mem:img-1' };
  const saved = await send('image', input);
  assert.equal(saved.state, 'queued_for_phone');
  assert.deepEqual(await send('image', input), saved);
  assert.equal((await send('image')).error, 'ID_PAYLOAD_CONFLICT');
  const rows = store.feed('a', 0, 20).items.filter(row => row.kind === 'assistant_message');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source_ref, 'coo-media:' + saved.id);
  assert.equal(store.get(saved.id).source_ref, rows[0].source_ref);
});

test('old media retains its original receipt without inferring how it was created', async t => {
  const { store, message, send } = replies(t);
  message('question');
  const input = { handle: 'mem:img-1' };
  const saved = await send('legacy', input);
  // Older records have the same public media reference as the phone feed.
  store.db.prepare('UPDATE records SET source_ref=? WHERE id=?').run('coo-media:' + saved.id, saved.id);
  assert.deepEqual(await send('legacy', input), saved);
  const replay = await send('legacy');
  assert.equal(replay.id, saved.id);
  assert.equal(replay.auto_tts, undefined);
  assert.equal((await send('legacy', { text: 'changed' })).error, 'ID_PAYLOAD_CONFLICT');
  assert.equal(store.feed('a', 0, 20).items.length, 2);
});

test('a pending implicit reply cannot follow a message discarded during speech synthesis', async t => {
  const { world, store, message, send } = replies(t);
  message('question');
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    ready.resolve();
    await release.promise;
    return Response.json({ ok: true, audio_base64: Buffer.from('voice').toString('base64') });
  });
  world.context.cfg.autoTts = { enabled: true };
  world.nativeDevices = { devices: () => [{ device_id: 'a', seen_at: new Date().toISOString(),
    capabilities: { tts: { voice_enabled: true, bluetooth_connected: true } } }] };
  const pending = send('voice');
  await ready.promise;
  store.settle('question', 'discarded');
  message('later');
  release.resolve();
  assert.equal((await pending).error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.ok(!store.feed('a', 0, 20).items.some(row => row.kind === 'assistant_message'));
  const spoken = await send('spoken');
  const replay = await send('spoken');
  assert.equal(replay.id, spoken.id);
  assert.equal(replay.auto_tts.reused, true);
  assert.equal((await send('spoken', { handle: 'mem:img-1' })).error, 'ID_PAYLOAD_CONFLICT');
});

test('reply stays on one phone, reuses the original message on retry and synthesizes at most once', async t => {
  const calls = [];
  const endpoint = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    res.end(JSON.stringify({ ok: true, audio_base64: Buffer.from('test audio').toString('base64') }));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => endpoint.close());
  const { world } = await setupWorld(t);
  const use = world.tools()[0].handler;
  const message = (id, device_id) => world.store.insert({ id, device_id, text: 'hello',
    created_at: new Date().toISOString() }, 'user_message');
  message('first', 'a');
  message('other', 'b');
  world.context.cfg.autoTts = { enabled: true, endpoint: 'http://127.0.0.1:' + endpoint.address().port };
  world.nativeDevices.devices = () => [{ device_id: 'a', seen_at: new Date().toISOString(),
    capabilities: { tts: { voice_enabled: true, bluetooth_connected: true, voice: 'default' } } }];
  const input = { action: 'reply', device_id: 'a', text: 'hello', tts_voice: 'test', tts_speed: 1.2 };
  const call = { role: 'main', callId: 'one' };
  const bad = await use({ ...input, in_reply_to: 'other' }, call);
  assert.equal(JSON.parse(bad.text).error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.equal(calls.length, 0);
  const sent = JSON.parse(await use(input, call));
  assert.equal(sent.auto_tts.ok, true);
  assert.equal(world.store.getMedia(sent.id).device_id, 'a');
  message('second', 'a');
  const retry = JSON.parse(await use(input, call));
  assert.equal(retry.id, sent.id);
  assert.equal(retry.auto_tts.reused, true);
  assert.equal(world.store.get(sent.id).in_reply_to, 'first');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].voice, 'test');
  assert.equal(calls[0].speed, 1.2);
});

test('concurrent speech retries reuse one reply and still check device, text and cancellation', { timeout: 10000 }, async t => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  let renders = 0;
  const endpoint = createServer(async (req, res) => {
    for await (const _ of req) { /* consume the request */ }
    const index = ++renders;
    if (index === 1) {
      ready.resolve();
      await release.promise;
    }
    res.end(JSON.stringify({ ok: true, audio_base64: Buffer.from('audio-' + index).toString('base64') }));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => { release.resolve(); endpoint.close(); endpoint.closeAllConnections(); });
  const { world } = await setupWorld(t);
  world.context.cfg.autoTts = { enabled: true, endpoint: 'http://127.0.0.1:' + endpoint.address().port };
  world.nativeDevices.poll({ device_id: 'a',
    capabilities: { tts: { voice_enabled: true, bluetooth_connected: true } } });
  const message = (id, device_id) => world.store.insert({ id, device_id, text: 'test',
    created_at: new Date().toISOString() }, 'user_message');
  message('question', 'a');
  message('other-device', 'b');
  const send = async (args = {}, ctx = {}) => {
    const reply = await world.tools()[0].handler({ action: 'reply', device_id: 'a', text: 'answer', ...args },
      { role: 'main', callId: 'repeated', ...ctx });
    return JSON.parse(reply.text ?? reply);
  };
  const first = send();
  await ready.promise;
  message('later', 'a');
  const cancel = new AbortController();
  const retries = [
    send(), send({ device_id: 'b' }), send({ text: 'different' }), send({}, { signal: cancel.signal }),
  ];
  cancel.abort();
  // A different call can finish before the first renderer is released.
  const separate = await send({}, { callId: 'independent' });
  release.resolve();
  const [original, retry, device, changed, aborted] = await Promise.all([first, ...retries]);
  assert.equal(renders, 2);
  assert.equal(original.state, 'queued_for_phone');
  assert.equal(retry.id, original.id);
  assert.equal(retry.server_seq, original.server_seq);
  assert.equal(retry.auto_tts.reused, true);
  assert.equal(world.store.get(retry.id).in_reply_to, 'question');
  assert.equal(world.store.get(separate.id).in_reply_to, 'later');
  assert.equal(device.error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.equal(changed.error, 'ID_PAYLOAD_CONFLICT');
  assert.equal(aborted.error, 'CALL_CANCELLED');
  assert.equal(world.store.feed('a', 0, 20).items.filter(item => item.kind === 'assistant_message').length, 2);
});

test('stopping the World cancels in-flight speech and its retries before a new deployment can receive them', { timeout: 10000 }, async t => {
  const ready = Promise.withResolvers();
  let renders = 0;
  const endpoint = createServer(req => { req.resume(); renders++; ready.resolve(); });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const { world, host } = await setupWorld(t);
  world.context.cfg.autoTts = { enabled: true, endpoint: 'http://127.0.0.1:' + endpoint.address().port };
  world.nativeDevices.poll({ device_id: 'a', capabilities: { tts: { voice_enabled: true, bluetooth_connected: true } } });
  world.store.insert({ id: 'source', device_id: 'a', text: 'test', created_at: new Date().toISOString() }, 'user_message');
  const send = () => world.tools()[0].handler({ action: 'reply', device_id: 'a', text: 'late reply' },
    { role: 'main', callId: 'same-call' });
  const first = send();
  await ready.promise;
  const repeated = send();
  await world.stop();
  await world.start(host);
  const results = await Promise.all([first, repeated]);
  assert.deepEqual(results.map(result => JSON.parse(result.text).error), ['MOBILE_STOPPED', 'MOBILE_STOPPED']);
  assert.equal(renders, 1);
  assert.equal(world.store.feed('a', 0, 20).items.filter(row => row.kind === 'assistant_message').length, 0);
});

test('speech requires opt-in, current phone consent and inline audio from a local endpoint', async () => {
  const run = (cfg, capabilities = {}, overrides = {}) => localSpeech({
    cfg, input: { text: 'hello' }, deviceId: 'a', limit: 64,
    devices: [{ device_id: 'a', seen_at: new Date().toISOString(),
      capabilities: { tts: { voice_enabled: true, bluetooth_connected: true, ...capabilities } } }],
    fetchImpl: async () => Response.json({ ok: true, path: 'ignored' }), ...overrides,
  });
  assert.equal((await run({})).receipt.reason, 'disabled');
  for (const flags of [{ muted: true }, { voice_enabled: false }, { in_call: true }, { bluetooth_connected: false }]) {
    assert.equal((await run({ enabled: true }, flags)).receipt.skipped, true);
  }
  assert.equal((await run({ enabled: true, endpoint: 'https://example.invalid' })).receipt.reason, 'local_endpoint_required');
  assert.equal((await run({ enabled: true })).receipt.reason, 'tts_audio_missing');
  assert.equal((await run({ enabled: true }, {}, { fetchImpl: async () => Response.json({ ok: true,
    audio_base64: Buffer.from('audio').toString('base64'), sha256: 'mismatch' }) })).receipt.reason, 'tts_hash_mismatch');
});

test('implicit replies respect a failed discard before and after the phone feed catches up', async t => {
  const { store, message, send } = replies(t);
  message('older');
  message('removed');
  store.db.exec(`CREATE TEMP TRIGGER no_state BEFORE INSERT ON feed WHEN NEW.kind='message_state'
    BEGIN SELECT RAISE(ABORT,'busy'); END`);
  assert.throws(() => store.settleBatch(new Map([['removed', 'discarded']])), /busy/);
  assert.equal(store.get('removed').delivery_state, 'accepted');
  const pending = await send('pending');
  assert.equal(store.get(pending.id).in_reply_to, 'older');
  assert.throws(() => store.settleBatch(new Map([['older', 'discarded']])), /busy/);
  assert.equal((await send('none')).error, 'PHONE_MESSAGE_NOT_FOUND');
  const explicit = await send('explicit', { in_reply_to: 'removed' });
  assert.equal(store.get(explicit.id).in_reply_to, 'removed');
  store.db.exec('DROP TRIGGER no_state');
  store.settleBatch();
  assert.equal((await send('after')).error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.deepEqual(await send('pending'), pending);
});

test('a hidden host event excludes its original even before the archive cursor commits', async t => {
  const { world, message, send, store } = replies(t);
  message('archived');
  const meta = { device_id: 'a', message_id: 'archived' };
  await world.host.pushEvent({ source: world.id, type: 'coo_mobile.message', senderKey: 'archived',
    contextDelivery: 'archive-only', meta });
  assert.equal((await send('implicit')).error, 'PHONE_MESSAGE_NOT_FOUND');
  const explicit = await send('explicit', { in_reply_to: 'archived' });
  assert.equal(store.get(explicit.id).in_reply_to, 'archived');
});

test('overlapping voice retries cannot retarget when the first render loses its original', async t => {
  const { world, message, send, store } = replies(t);
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const synth = t.mock.method(globalThis, 'fetch', async () => {
    ready.resolve();
    await release.promise;
    return Response.json({ ok: true, audio_base64: Buffer.from('voice').toString('base64') });
  });
  world.context.cfg.autoTts = { enabled: true };
  world.nativeDevices = { devices: () => [{ device_id: 'a', seen_at: new Date().toISOString(),
    capabilities: { tts: { voice_enabled: true, bluetooth_connected: true } } }] };
  message('removed');
  const first = send('voice');
  await ready.promise;
  const retry = send('voice');
  store.db.exec(`CREATE TEMP TRIGGER no_state BEFORE INSERT ON feed WHEN NEW.kind='message_state'
    BEGIN SELECT RAISE(ABORT,'busy'); END`);
  assert.throws(() => store.settleBatch(new Map([['removed', 'discarded']])), /busy/);
  message('later');
  release.resolve();
  for (const result of await Promise.all([first, retry])) assert.equal(result.error, 'PHONE_MESSAGE_NOT_FOUND');
  assert.equal(synth.mock.callCount(), 1);
  assert.ok(!store.feed('a', 0, 20).items.some(row => row.kind === 'assistant_message'));
  const next = await send('independent');
  assert.equal(store.get(next.id).in_reply_to, 'later');
});
