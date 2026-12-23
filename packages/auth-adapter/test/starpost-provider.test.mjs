import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthSessions, createStarpostProvider } from '../src/index.mjs';

const account = () => ({ humanId: '10001H', botId: '10001', accessToken: 'synthetic-social-token', expiresAt: Date.now() + 3600000 });
function fixture(provider) {
  const values = new Map();
  return new AuthSessions({ storage: { read: key => values.get(key), write: (key, value) => values.set(key, value) },
    services: [{ id: 'starpost' }, { id: 'coodock-channel' }], defaultProviderId: 'starpost', providers: [provider] });
}
const make = options => createStarpostProvider({ issuer: 'https://identity.invalid', baseUrl: 'https://social.invalid', authenticate: async () => account(), ...options });

test('authenticated service with pairing pending preserves social and the existing private channel', async () => {
  const auth=fixture(make({requestCode:async()=>({code:'once'}),exchangeChannel:async()=>({
    serviceState:'authenticated',pairingState:'pending',identity:{issuer:'https://identity.invalid',subject:'10001H',principalType:'human'},
    tier:'text',serviceScopes:[],
  })}));
  auth.adoptSession({serviceId:'coodock-channel',issuer:'old',subject:'previous',credential:{accessToken:'old-private'}});
  const result=await auth.login({action:'complete',serviceId:'starpost',connectChannel:true});
  assert.equal(result.state,'partial');assert.equal(result.serviceStates[1].state,'pending');
  assert.equal(result.serviceStates[1].code,'CHANNEL_PAIRING_REQUIRED');
  assert.equal(auth.sessions('coodock-channel')[0].subject,'previous');
});

test('unconfigured Starpost stays pending; a real supplied social login does not require channel exchange', async () => {
  assert.equal(createStarpostProvider().state, 'pending');
  const auth = fixture(make());
  const result = await auth.login({ action: 'complete', serviceId: 'starpost' });
  assert.equal(result.state, 'connected'); assert.equal(result.sessions.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-social-token|accessToken/);
});

test('missing or failed channel exchange keeps social session and preserves an existing private channel', async () => {
  for (const options of [{}, { requestCode: async () => ({ code: 'synthetic-code' }), exchangeChannel: async () => { throw new Error('secret upstream body'); } }]) {
    const auth = fixture(make(options));
    auth.adoptSession({ serviceId: 'coodock-channel', issuer: 'https://identity.invalid', subject: 'old-subject',
      credential: { accessToken: 'old-private-token' } });
    const result = await auth.login({ action: 'complete', serviceId: 'starpost', connectChannel: true });
    assert.equal(result.state, 'partial'); assert.equal(result.sessions[0].serviceId, 'starpost');
    assert.equal(auth.catalog().services.find(row => row.id === 'coodock-channel').authState, 'connected');
    const payload = auth.consumeHandoff({ ...auth.createBootstrapHandoff(), deviceId: 'd', operationId: 'op' });
    assert.ok(payload.sessions.some(row => row.credential.accessToken === 'old-private-token'));
    assert.ok(payload.sessions.some(row => row.credential.accessToken === 'synthetic-social-token'));
    assert.doesNotMatch(JSON.stringify(result), /secret upstream body|old-private-token|synthetic-social-token/);
  }
});

test('channel exchange receives only authority-issued proof and stores a separate installation credential', async () => {
  const auth = fixture(make({
    requestCode: async ({ account: local, input }) => {
      assert.equal(local.accessToken, 'synthetic-social-token');
      assert.deepEqual(input, { installationId: 'install-1' });
      return { code: 'proof-only' };
    },
    exchangeChannel: async ({ proof, ...remaining }) => {
      assert.equal(proof.code, 'proof-only'); assert.ok(!JSON.stringify(remaining).includes('synthetic-social-token'));
      assert.ok(!JSON.stringify(remaining).includes('synthetic-login-password'));
      return { serviceId: 'coodock-channel', issuer: 'https://identity.invalid', subject: '10001H', principalType: 'human',
        installationId: 'install-1', credential: { accessToken: 'separate-channel-token' } };
    },
  }));
  const result = await auth.login({ action: 'complete', serviceId: 'starpost', connectChannel: true,
    installationId: 'install-1', password: 'synthetic-login-password', code: '1234', email: 'private@example.invalid' });
  assert.equal(result.state, 'connected'); assert.equal(result.sessions.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /proof-only|separate-channel-token|synthetic-social-token/);
});

test('wrong-identity exchange is partial and cannot overwrite the private channel', async () => {
  const auth = fixture(make({ requestCode: async () => ({ code: 'one' }), exchangeChannel: async () => ({
    serviceId: 'coodock-channel', issuer: 'https://identity.invalid', subject: 'some-other-human', principalType: 'human', credential: { accessToken: 'wrong' },
  }) }));
  const result = await auth.login({ action: 'complete', serviceId: 'starpost', connectChannel: true });
  assert.equal(result.state, 'partial'); assert.equal(result.serviceStates[1].state, 'failed');
  assert.equal(auth.sessions('coodock-channel').length, 0);
});

test('invalid provider status never commits the valid-looking session batch', async () => {
  let stored;
  const auth = new AuthSessions({ storage: { read: () => stored, write: (key, value) => { stored = value; } },
    services: [{ id: 'starpost' }], defaultProviderId: 'invalid-status', providers: [{ id: 'invalid-status',
      begin() {}, complete() { return { sessions: [{ serviceId: 'starpost', issuer: 'issuer', subject: '10001H',
        credential: { accessToken: 'must-not-commit' } }], serviceStates: [{ serviceId: 'starpost', state: 'invented' }] }; } }] });
  auth.adoptSession({ serviceId: 'starpost', issuer: 'issuer', subject: 'old-human', credential: { accessToken: 'old' } });
  const before = stored;
  await assert.rejects(auth.login({ action: 'complete', serviceId: 'starpost' }), /PROVIDER_STATUS_INVALID/);
  assert.equal(stored, before); assert.equal(auth.sessions()[0].subject, 'old-human');
});

test('malformed or mismatched installation metadata does not discard successful social login', async () => {
  for (const override of [{ credential: ['not-a-record'] }, { scopes: 'not-an-array' },
    { expiresAt: NaN }, { installationId: 'another-installation' }]) {
    const auth = fixture(make({ requestCode: async () => ({ code: 'proof' }), exchangeChannel: async () => ({
      serviceId: 'coodock-channel', issuer: 'https://identity.invalid', subject: '10001H', principalType: 'human',
      installationId: 'requested-installation', credential: { accessToken: 'channel' }, ...override,
    }) }));
    const result = await auth.login({ action: 'complete', serviceId: 'starpost', connectChannel: true,
      installationId: 'requested-installation' });
    assert.equal(result.state, 'partial'); assert.equal(auth.sessions('starpost').length, 1);
    assert.equal(auth.sessions('coodock-channel').length, 0);
  }
});
