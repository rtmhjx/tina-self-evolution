import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthSessions, AuthError, authSessionKey, createProviderBridge } from '../src/index.mjs';

function fixture(options = {}) {
  const values = new Map();
  const storage = { read: key => values.get(key), write: (key, value) => values.set(key, value) };
  const config = { storage, storageKey: 'independent-app-sessions', services: [{ id: 'arbitrary-drawing-service', title: 'Drawing' }],
    defaultProviderId: 'test-hub', handoffEndpoint: '/custom-auth/handoff', ...options };
  return { values, storage, config, auth: new AuthSessions(config) };
}

function session(overrides = {}) {
  return { serviceId: 'arbitrary-drawing-service', issuer: 'https://issuer.invalid', subject: 'subject-a',
    credential: { kind: 'bearer', accessToken: 'synthetic-private-service-token' }, ...overrides };
}

const privateResult = auth => auth.consumeHandoff({ ...auth.createBootstrapHandoff(), deviceId: 'test-device', operationId: 'test-install' });

test('arbitrary services use host read/write storage without a framework and preserve legacy active keys', () => {
  const { auth, values, config } = fixture();
  auth.adoptSession(session({ botId: 'legacy-bot' }));
  const saved = JSON.parse(values.get('independent-app-sessions'));
  assert.equal(saved.active['arbitrary-drawing-service'], JSON.stringify(['arbitrary-drawing-service', 'https://issuer.invalid', 'subject-a', 'legacy-bot']));
  assert.equal(authSessionKey(saved.sessions[0]), saved.active['arbitrary-drawing-service']);
  const restored = new AuthSessions(config);
  assert.equal(restored.sessions()[0].active, true);
  assert.equal(restored.catalog().services[0].authState, 'connected');
  assert.equal(privateResult(restored).sessions[0].credential.accessToken, 'synthetic-private-service-token');
});

test('unconfigured Hub is pending, does not call a network and does not overwrite previous sessions', async () => {
  const { auth, values } = fixture();
  auth.adoptSession(session());
  const before = values.get('independent-app-sessions');
  await assert.rejects(auth.login({ serviceId: 'arbitrary-drawing-service' }), error => error instanceof AuthError && error.message === 'AUTH_PROVIDER_PENDING');
  assert.equal(values.get('independent-app-sessions'), before);
  assert.equal(auth.catalog().providers[0].state, 'pending');
  assert.deepEqual(createProviderBridge({ id: 'another-hub' }), { id: 'another-hub', title: 'another-hub', state: 'pending' });
  const explicitlyPending = createProviderBridge({ id: 'pending-hub',
    driver: { state: 'pending', begin() {}, complete() {} }, exchange() {} });
  assert.equal(explicitlyPending.state, 'pending');
});

test('bot installations and human identity remain separate and scoped metadata survives restore and private handoff', () => {
  const { auth, config } = fixture();
  const bot = { principalType: 'bot', installationId: 'server-installation', scopes: ['messages:read', 'messages:send'],
    audience: ['arbitrary-drawing-service'], serviceSubject: 'local-bot-7' };
  auth.adoptSession(session({ principalType: 'human' }));
  auth.adoptSession(session(bot));
  auth.adoptSession(session({ ...bot, installationId: 'phone-installation', credential: { accessToken: 'synthetic-phone-token' } }));
  const restored = new AuthSessions(config);
  assert.equal(restored.sessions().length, 3);
  restored.selectSession(session(bot));
  const full = privateResult(restored).sessions[0];
  for (const [key, value] of Object.entries(bot)) assert.deepEqual(full[key], value);
  assert.equal(full.credential.accessToken, 'synthetic-private-service-token');
  restored.logout({ serviceId: bot.audience[0], principalType: 'bot', installationId: 'server-installation' });
  assert.equal(restored.sessions().length, 2);
  assert.ok(restored.sessions().some(item => item.principalType === 'human'));
  assert.ok(restored.sessions().some(item => item.installationId === 'phone-installation'));
});

test('provider driver and service exchange are replaceable ports with no hard-coded endpoint', async () => {
  const calls = [];
  const driver = {
    async begin(input) { calls.push(['begin', input]); return { flowId: 'flow-1', authorizationUrl: 'https://chosen-hub.invalid/signin' }; },
    async complete(input) { calls.push(['complete', input]); return { verifiedAssertion: 'synthetic-private-assertion' }; },
  };
  const provider = createProviderBridge({ id: 'test-hub', driver, async exchange({ serviceId, authorization, input }) {
    calls.push(['exchange', serviceId, authorization, input.operationId]);
    return [session({ principalType: 'bot', installationId: 'server-a', scopes: ['draw'], audience: serviceId })];
  } });
  const { auth } = fixture({ providers: [provider] });
  const begun = await auth.login({ serviceId: 'arbitrary-drawing-service' });
  assert.equal(begun.authorizationUrl, 'https://chosen-hub.invalid/signin');
  const completed = await auth.login({ action: 'complete', serviceId: 'arbitrary-drawing-service', operationId: 'exchange-operation', code: 'synthetic-code' });
  assert.equal(completed.sessions[0].installationId, 'server-a');
  assert.equal(calls[2][0], 'exchange');
  assert.deepEqual(calls[2][2], { verifiedAssertion: 'synthetic-private-assertion' });
  assert.equal(calls[2][3], 'exchange-operation');
  assert.doesNotMatch(JSON.stringify([auth.catalog(), completed]), /synthetic-private|accessToken|credential|verifiedAssertion/);
});

test('failed driver, exchange, invalid batch and storage failure leave previous in-memory and durable sessions intact', async () => {
  const { auth, values, storage } = fixture();
  auth.adoptSession(session());
  const before = values.get('independent-app-sessions');
  for (const variant of ['driver', 'exchange', 'batch']) {
    auth.registerProvider(createProviderBridge({ id: 'test-hub', driver: {
      async begin() { return {}; },
      async complete() { if (variant === 'driver') throw new Error('driver unavailable'); return { verified: true }; },
    }, async exchange() {
      if (variant === 'exchange') throw new Error('exchange unavailable');
      return [session({ subject: 'new-user' }), session({ serviceId: 'not-registered' })];
    } }));
    await assert.rejects(auth.login({ action: 'complete' }));
    assert.equal(values.get('independent-app-sessions'), before);
    assert.equal(auth.sessions()[0].subject, 'subject-a');
  }
  storage.write = () => { throw new Error('disk unavailable'); };
  assert.throws(() => auth.adoptSession(session({ subject: 'another-user' })), /disk unavailable/);
  assert.equal(values.get('independent-app-sessions'), before);
  assert.equal(auth.sessions()[0].subject, 'subject-a');
});

test('one Bot may have multiple service installations without inventing an owner or multiple active selections', async () => {
  const provider = createProviderBridge({ id: 'test-hub', driver: {
    async begin() { return { flowId: 'synthetic-bot-flow' }; },
    async complete() { return { bot: 'verified-independent-bot' }; },
  }, async exchange() {
    return ['install-a', 'install-b'].map(installationId => session({ principalType: 'bot', subject: 'verified-independent-bot', installationId }));
  } });
  const { auth } = fixture({ providers: [provider] });
  const result = await auth.login({ action: 'complete' });
  assert.equal(result.sessions.length, 2);
  assert.equal(result.sessions.filter(item => item.active).length, 1);
  assert.equal(result.sessions.find(item => item.active).installationId, 'install-b');
  assert.ok(result.sessions.every(item => !('ownerId' in item) && !('humanId' in item)));
  assert.equal(auth.sessions().length, 2);
});

test('invalid metadata fails before save and does not silently collapse installation identity', () => {
  const { auth, values } = fixture();
  auth.adoptSession(session());
  const before = values.get('independent-app-sessions');
  for (const invalid of [{ principalType: 'owner' }, { installationId: '' }, { scopes: ['read', 1] }, { audience: [] }]) {
    assert.throws(() => auth.adoptSession(session(invalid)), AuthError);
    assert.equal(values.get('independent-app-sessions'), before);
  }
});

test('handoff remains short-lived, device-bound, replayable for one operation and invalidated by local logout', () => {
  let now = 10;
  const { auth } = fixture({ now: () => now, ticketLifetimeMs: 50 });
  auth.adoptSession(session());
  const ticket = auth.createBootstrapHandoff({ deviceId: 'device-a' });
  assert.equal(ticket.endpoint, '/custom-auth/handoff');
  assert.doesNotMatch(JSON.stringify(ticket), /credential|synthetic-private/);
  const request = { ...ticket, deviceId: 'device-a', operationId: 'same-operation' };
  const first = auth.consumeHandoff(request);
  assert.deepEqual(auth.consumeHandoff(request), first);
  assert.throws(() => auth.consumeHandoff({ ...request, deviceId: 'device-b' }), /DEVICE_MISMATCH/);
  assert.throws(() => auth.consumeHandoff({ ...request, operationId: 'another-operation' }), /ALREADY_CONSUMED/);
  now = 61;
  assert.throws(() => auth.consumeHandoff(request), /EXPIRED/);
  const next = auth.createBootstrapHandoff();
  auth.logout({ serviceId: 'arbitrary-drawing-service' });
  assert.throws(() => auth.consumeHandoff({ ...next, deviceId: 'device-a', operationId: 'same-operation' }), /INVALID_OR_EXPIRED/);
});

test('read-only and invalid existing storage are not overwritten or reported connected', () => {
  const { config, values } = fixture();
  const readonly = new AuthSessions({ ...config, storage: { read: () => undefined } });
  assert.throws(() => readonly.adoptSession(session()), /STORAGE_UNAVAILABLE/);
  values.set('independent-app-sessions', 'unreadable-existing-state');
  const invalid = new AuthSessions(config);
  assert.equal(invalid.catalog().storage, 'invalid');
  assert.throws(() => invalid.adoptSession(session()), /STORAGE_INVALID/);
  assert.equal(values.get('independent-app-sessions'), 'unreadable-existing-state');
});
