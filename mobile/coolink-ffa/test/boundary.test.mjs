import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_HUB_URL, createFfaClient, normalizeHubBase } from '../app/ffa.js';

test('默认只连公开身份域名，初始状态不含配对目标', async () => {
  assert.equal(DEFAULT_HUB_URL, 'https://ffahub.net');
  for (const invalid of ['http://ffahub.net', 'https://u@hub.example', 'https://hub.example/private', 'https://hub.example/?key=test']) {
    assert.throws(() => normalizeHubBase(invalid));
  }
  const client = createFfaClient({ fetchImpl: () => assert.fail('unexpected HTTP request') });
  const state = await client.load();
  assert.equal(state.hubUrl, DEFAULT_HUB_URL);
  assert.equal(state.publicEndpoint, '');
  assert.equal(state.session, null);
  assert.deepEqual(client.linkCandidates, []);
});

test('网页授权使用指定域名和无 Cookie 请求，初始短码不能授权', async () => {
  const calls = [];
  const client = createFfaClient({
    fetchImpl: async (url, opts) => {
      calls.push(url);
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.headers.authorization, undefined);
      assert.deepEqual(Object.keys(JSON.parse(opts.body)).sort(), ['challenge', 'label']);
      return Response.json({ ok: true, result: {
        shortCode: 'sample', hostLoginId: 'sample', authorizationUrl: 'https://ffahub.net/authorize'
      } });
    }
  });
  await client.beginHostLogin();
  assert.deepEqual(calls, [DEFAULT_HUB_URL + '/v1/host-login/begin']);
  assert.equal(client.loginUntil, 0);
  assert.deepEqual(client.linkCandidates, []);
  assert.equal(client.state.pendingHost.verifier, undefined);
  client.cancelPending();
});

test('Web 安装只含 Coo 内置包，Android 应用标识独立', () => {
  const figures = JSON.parse(readFileSync(new URL('../pet/figures.json', import.meta.url), 'utf8'));
  assert.deepEqual(figures.map(x => x.id), ['coo']);
  const xml = readFileSync(new URL('../android/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(xml, /package="net\.tina\.selfevolution\.coolink"/);
  assert.match(xml, /android:allowBackup="false"/);
});
