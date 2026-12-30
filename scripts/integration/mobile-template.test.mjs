import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import product from '../../app/product.cjs';
import { DEFAULT_AUTO_TTS_CONFIG } from '../../packages/cortico-world-milkcoo-app/src/auto-tts.mjs';
import { mobileInput } from '../mobile-input.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { addBootstrap } from '../../packages/cortico-world-milkcoo-app/src/apk-bootstrap.mjs';
import { MOBILE_TEMPLATE_MAX_BYTES, MOBILE_TEMPLATE_NAME, verifyMobileTemplate } from '../mobile-template.ts';

const candidate = process.env.TINA_TEST_MOBILE_TEMPLATE ||
  new URL('../../packages/cortico-world-milkcoo-app/client/' + MOBILE_TEMPLATE_NAME, import.meta.url);
const unsigned = process.env.TINA_TEST_UNSIGNED_TEMPLATE;
const legacy = process.env.TINA_TEST_LEGACY_TEMPLATE;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('no app listener competes with the phone voice service', () => {
  const voice = Number(new URL(DEFAULT_AUTO_TTS_CONFIG.endpoint).port);
  for (const name of product.products) {
    const productName = name.split('-').map(n => n[0].toUpperCase() + n.slice(1)).join(' ');
    const { port, mobilePort, peerPort, petPort } = product.productOf({ name, productName });
    assert.ok(![port, mobilePort, peerPort, petPort].includes(voice), productName);
  }
});

test('packaging is opt-in and requires both an absolute path and a pin', () => {
  assert.equal(mobileInput({}), undefined);
  for (const env of [
    { TINA_ANDROID_TEMPLATE: '/path' },
    { TINA_ANDROID_SHA256: '0'.repeat(64) },
    { TINA_ANDROID_TEMPLATE: 'relative.apk', TINA_ANDROID_SHA256: '0'.repeat(64) },
  ]) assert.throws(() => mobileInput(env), /TINA_ANDROID_TEMPLATE/);
});

test('mobile release input requires a bounded APK with an existing Android signing block', () => {
  assert.throws(() => verifyMobileTemplate('test'), /APK_SIZE_INVALID/);
  assert.throws(() => verifyMobileTemplate(Buffer.alloc(128)), /APK_SIZE_INVALID/);
  assert.throws(() => verifyMobileTemplate(Buffer.alloc(MOBILE_TEMPLATE_MAX_BYTES + 1)), /APK_SIZE_INVALID/);
  assert.throws(() => verifyMobileTemplate(Buffer.alloc(1024 * 1024)), /APK_EOCD_NOT_FOUND/);
});

test('neutral v88 is read-only, personalized copies cannot become templates', {
  skip: !process.env.TINA_TEST_MOBILE_TEMPLATE && !existsSync(candidate) && 'Set TINA_TEST_MOBILE_TEMPLATE to the generic v88 APK',
}, () => {
  const raw = readFileSync(candidate);
  const original = hash(raw);
  const checked = verifyMobileTemplate(raw);
  const file = candidate instanceof URL ? fileURLToPath(candidate) : candidate;
  assert.equal(hash(mobileInput({ TINA_ANDROID_TEMPLATE: file, TINA_ANDROID_SHA256: original }).data), original);
  assert.throws(() => mobileInput({ TINA_ANDROID_TEMPLATE: file, TINA_ANDROID_SHA256: '0'.repeat(64) }), /APK_PIN_MISMATCH/);
  assert.equal(checked.bytes, raw.length);
  assert.equal(checked.packageName, 'net.tina.selfevolution.coodock');
  assert.equal(checked.versionCode, 88);
  assert.equal(checked.versionName, '0.6.0-beta.18');
  assert.ok(checked.schemes.length > 0);
  for (const connection of [
    { endpoint: 'http://127.0.0.1:18001', token: 'test-only' },
    { pairCode: 'temporary' },
    { relay: { key: 'test-only' } },
    {},
  ]) {
    const personalized = addBootstrap(raw, connection);
    assert.throws(() => verifyMobileTemplate(personalized), /APK_PERSONALIZED/);
  }
  assert.equal(hash(raw), original);
});

test('unsigned v88 is not an installable template', { skip: !unsigned && 'Set TINA_TEST_UNSIGNED_TEMPLATE' }, () => {
  assert.throws(() => verifyMobileTemplate(readFileSync(unsigned)), /APK_SIGNING_BLOCK_REQUIRED/);
});

test('the beta.1 template cannot enter the v88 slot', { skip: !legacy && 'Set TINA_TEST_LEGACY_TEMPLATE' }, () => {
  assert.throws(() => verifyMobileTemplate(readFileSync(legacy)), /APK_TELEMETRY_CONFIGURED/);
});
