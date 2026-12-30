import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHmac, createHash } from 'node:crypto';
import { createServer } from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createFfaClient } from '../app/ffa.js';
import { parseEndpoint } from '../app/endpoint.js';
import { coolinkDefinition, PROMPTS } from '../gen/link.js';

const hubUrl = 'https://hub.example';
async function client(extra = {}) {
  const session = { hubUrl, subject: 'fixture-user', expiresAt: Date.now() + 60000,
    authMode: 'mobile', confirmed: true, verifier: 'fixture-private', token: 'fixture-secret', ...extra };
  const ffa = createFfaClient({ fetchImpl: () => assert.fail('unexpected Hub request'), storage: { getItem: () => JSON.stringify({ hubUrl, session }), setItem() {} } });
  await ffa.load();
  return ffa;
}

test('Hub session validation, World prompts and phone events', async () => {
  for (const bad of [{ confirmed: false }, { confirmed: undefined }, { expiresAt: 1 }, { expiresAt: null }, { subject: ' ' }, { hubUrl: '' }, { authMode: '?' }]) {
    assert.equal((await client(bad)).loginUntil, 0);
  }
  assert.ok((await client({ authMode: 'host-login' })).loginUntil);
  const ffa = await client(), events = [], calls = [];
  const phone = {
    front: () => true, figure: () => null, started() {}, stopped() {}, status() {},
    hubLoginUntil: () => ffa.loginUntil,
    say: () => calls.push('say'), ask: () => calls.push('ask'), act: () => calls.push('act'),
  };
  const def = coolinkDefinition(phone, () => {});
  const w = def.create({ cfg: def.defaults() });
  assert.equal(w.id, 'coolink-app');
  for (const prompt of Object.values(PROMPTS)) assert.match(prompt, /{{phone.hub}}/);
  assert.equal(w.envPromptVars()['phone.hub'], '已登录');
  await w.start({ language: () => 'en', pushDeferred() {}, pushEvent: e => events.push(e) });
  const vars = w.envPromptVars();
  assert.equal(vars['phone.hub'], 'signed in');
  phone.figure = () => ({ vocab: [{ id: 'wave', names: {}, kind: 'motion' }] });
  const tools = Object.fromEntries(w.tools().map(t => [t.name, t.handler]));
  const result = await tools.phone_say({ script: 'hello' }, { callId: 'test-say' });
  const receipt = JSON.parse(result.split('\n')[0]);
  assert.deepEqual(receipt, {
    world_id: w.id, operation_id: 'test-say', action: 'phone_say',
    phase: 'accepted', outcome: 'pending', evidence: 'world_only',
  });
  assert.equal(events[0].meta.operation_id, receipt.operation_id);
  assert.equal((await tools.phone_say({ script: ' ' })).failed, true);
  await tools.phone_ask({ question: 'OK?' });
  await tools.phone_act({ actions: ['wave'] });
  assert.deepEqual(calls, ['say', 'ask', 'act']);
  assert.deepEqual(events.map(e => [e.type, e.meta.kind]), [['coolink-app.self','say'], ['coolink-app.self','ask']]);
  assert.doesNotMatch(JSON.stringify([events, vars]), /fixture-|verifier|token/i);
  phone.figure = () => null;
  await ffa.logout();
  assert.equal(w.envPromptVars()['phone.hub'], 'no active session');
  phone.hubLoginUntil = () => 1;
  assert.equal(w.envPromptVars()['phone.hub'], 'no active session');
  await w.stop();
});

test('public TLS, prefix, LAN and invalid endpoints', () => {
  assert.equal(parseEndpoint('edge.example/api').wsUrl, 'wss://edge.example/api/link/v1');
  assert.equal(parseEndpoint('wss://edge.example:8443/api/link/v1').httpBase, 'https://edge.example:8443/api');
  assert.equal(parseEndpoint('192.168.1.2').wsUrl, 'ws://192.168.1.2:17790/link/v1');
  for (const raw of ['http://edge.example', 'ws://edge.example', 'user@edge.example', 'https://user@edge.example']) {
    assert.throws(() => parseEndpoint(raw));
  }
});

test('loopback HTTPS proof and WSS retry after failed route', { timeout: 10000 }, async t => {
  const dir = mkdtempSync('./.ffa-test-');
  t.after(() => rmSync(dir, { recursive: true }));
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','key','-out','cert'], { cwd: dir, stdio: 'ignore' });
  const cert = readFileSync(dir + '/cert'), key = readFileSync(dir + '/key');
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([cert.toString()]);
  t.after(() => tls.setDefaultCACertificates(roots));
  const paths = [], token = 'local-pair', sockets = new Set();
  const server = createServer({ cert, key }, async (req, res) => {
    paths.push(req.url);
    let data = '';
    for await (const chunk of req) data += chunk;
    assert.doesNotMatch(data, /fixture-/);
    const hash = createHash('sha256').update(token).digest('hex');
    const proof = createHmac('sha256', hash).update(JSON.parse(data).nonce).digest('hex');
    res.end(JSON.stringify({ proof: req.url.startsWith('/bad/') ? '' : proof }));
  });
  server.on('upgrade', (req, socket) => {
    paths.push(req.url);
    sockets.add(socket);
    socket.on('error', () => {});
    assert.equal(req.headers['sec-websocket-protocol'].replaceAll(' ', ''), 'cortico,token.' + token);
    if (req.url !== '/good/link/v1') return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade',
      'Sec-WebSocket-Protocol: cortico','Sec-WebSocket-Accept: ' + accept,'',''].join('\r\n'));
    socket.once('data', () => server.emit('connected'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  const base = 'https://127.0.0.1:' + server.address().port;
  t.diagnostic('isolated TLS listener ' + base);
  const ffa = await client({ endpoints: [base + '/bad', base + '/blocked', base + '/good'] });
  const hooks = registerHooks({ resolve(id, ctx, next) {
    return next(id === '/gen/link.js' ? new URL('../gen/link.js', import.meta.url).href : id, ctx);
  } });
  const { createLink } = await import('../app/link.js');
  hooks.deregister();
  let saved = { token, hub: 'local', computer: { id: 'core', address: base + '/dead' } };
  const link = createLink({ ffa, phone: { front: () => true, figure: () => null },
    keep: { get: () => saved, set: value => { saved = value; } } });
  t.after(() => link.disconnect());
  const connected = once(server, 'connected', { signal: AbortSignal.timeout(7000) });
  link.start();
  await connected;
  assert.deepEqual(paths, ['/dead/link/v1','/bad/api/link/prove','/blocked/api/link/prove','/blocked/link/v1','/bad/api/link/prove','/good/api/link/prove','/good/link/v1']);
  assert.equal(saved.computer.address, base + '/good');
  assert.doesNotMatch(JSON.stringify(saved), /fixture-/);
});
