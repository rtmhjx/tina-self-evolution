import test from 'node:test';
import assert from 'node:assert/strict';
import { createFfaClient, DEFAULT_HUB_URL } from '../app/ffa.js';
import { readMarket } from '../app/market.js';

const future = () => Date.now() + 60000;
const begin = { shortCode: 'example', hostLoginId: 'flow', authorizationUrl: 'https://hub.example/auth' };
const identity = () => ({ status: 'ready', subject: 'example', expiresAt: future() });
function fixture(queue, raw = null) {
  const storage = { getItem: () => JSON.stringify(raw), setItem: (_, v) => { raw = JSON.parse(v); } };
  const client = createFfaClient({ storage, fetchImpl: async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    const result = queue.shift();
    return Response.json({ ok: true, result: await result });
  } });
  return { client, record: () => raw };
}

test('host pending, ready, secure candidates, isolated logout', async () => {
  const { client, record } = fixture([begin, { status: 'pending' }, identity(),
    { status: 'ready', session: { ...identity(), publicEndpoint: 'wss://link.example' } }]);
  await client.beginHostLogin();
  assert.equal((await client.pollHostLogin()).ready, false);
  await client.pollHostLogin();
  assert.ok(client.loginUntil);
  assert.deepEqual(client.linkCandidates, ['https://link.example']);
  assert.ok(!JSON.stringify(client.state).includes('verifier'));
  await client.logout();
  assert.equal(record().session, null);
  assert.deepEqual(client.linkCandidates, []);
});
test('invalid restored sessions are cleared', async () => {
  for (const change of [{ expiresAt: 1 }, { expiresAt: null }, { hubUrl: 'https://other.example' }, { subject: '' }]) {
    const { client, record } = fixture([], { hubUrl: DEFAULT_HUB_URL, session: { hubUrl: DEFAULT_HUB_URL, authMode: 'host-login', ...identity(), ...change } });
    await client.load();
    assert.equal(client.state.session, null);
    assert.equal(record().session, null);
  }
});
test('cancel during identity rejects late completion', async () => {
  const { client } = fixture([begin, identity()]);
  await client.beginHostLogin();
  const pending = client.pollHostLogin();
  client.cancelPending();
  await assert.rejects(pending);
  assert.equal(client.loginUntil, 0);
});
test('expiry and Hub switch invalidate login', async () => {
  const { client } = fixture([begin, identity()]);
  await client.beginHostLogin();
  await client.pollHostLogin({ service: '' });
  await client.setConfig({ hubUrl: 'https://other.example' });
  assert.equal(client.loginUntil, 0);
  const f = fixture([], { hubUrl: DEFAULT_HUB_URL, session: { ...identity(), hubUrl: DEFAULT_HUB_URL, authMode: 'host-login', expiresAt: Date.now() + 30 } });
  await f.client.load();
  assert.ok(f.client.loginUntil);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(f.record().session, null);
});
test('mobile code alone cannot establish session', async () => {
  const { client } = fixture([{ status: 'credentials', flowId: 'flow' }, { status: 'consent', account: { id: 'example' } },
    { authorizationCode: 'sample', expiresAt: future() }]);
  await assert.rejects(client.authenticateMobile({ email: 'demo@example.org' }), /短码/);
  assert.equal(client.loginUntil, 0);
});
test('fixed reads, filtered packages, projected fields, partial and denied', async () => {
  const paths = [];
  const [worlds, installed, search] = await readMarket(async (path, signal) => {
    paths.push(path);
    assert.ok(signal instanceof AbortSignal);
    if (paths.length === 1) return { worlds: [null, { id: 'sample', tools: [{ name: 'read', args: 'hidden' }], config: 'hidden' }] };
    if (paths.length === 2) return { extensions: [{ name: 'bad', kind: 'theme' }, { name: 'good', kind: 'world' }], partial: true };
    throw Object.assign(new Error('hidden'), { status: 403 });
  });
  assert.deepEqual(paths, ['/api/worlds', '/api/extensions', '/api/extensions/search?kind=world']);
  assert.deepEqual(worlds.items[0].caps, ['工具 · read']);
  assert.ok(!JSON.stringify(worlds).includes('hidden'));
  assert.equal(installed.items.length, 1);
  assert.ok(installed.partial);
  assert.match(search.note, /权限/);
});
test('empty, malformed and truncated lists', async () => {
  const [a,b,c] = await readMarket(async () => ({ worlds: [], extensions: {}, hits: Array(151).fill({ name: 'sample' }) }));
  assert.equal(a.items.length, 0);
  assert.ok(b.note);
  assert.equal(c.items.length, 150);
  assert.ok(c.partial);
});
test('mobile matching session restores, pairing code remains transient', async () => {
  const { client, record } = fixture([{ status: 'credentials', flowId: 'flow' },
    { status: 'consent', account: { id: 'example' } }, { session: identity() }]);
  await client.authenticateMobile({ email: 'demo@example.org' });
  await client.setConfig({ publicEndpoint: 'https://link.example/link-pair?core=demo&code=sample' });
  assert.ok(!JSON.stringify(record()).includes('code='));
  const restored = fixture([], record()).client;
  await restored.load();
  assert.ok(restored.loginUntil);
  assert.deepEqual(restored.linkCandidates, ['https://link.example']);
});
test('unrelated service identity cannot supply a route', async () => {
  const { client } = fixture([begin, identity(), { status: 'ready',
    session: { ...identity(), subject: 'other', publicEndpoint: 'https://other.example' } }]);
  await client.beginHostLogin();
  await client.pollHostLogin();
  assert.ok(client.loginUntil);
  assert.deepEqual(client.linkCandidates, []);
});
