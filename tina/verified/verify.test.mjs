// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  SNAPSHOT, KEY_FILE, CATALOG_URL, PUBLIC_KEY_URL, checkPanel,
  checkService, isNewer, panelURL, readSigned, verifyCatalog,
} from './verify.mjs';

const raw = await readFile(SNAPSHOT);
const key = await readFile(KEY_FILE);
const good = readSigned(raw, key);

test('默认离线运行，不发网络请求，保留受签名约束的当前版本', async () => {
  const result = await verifyCatalog({ get: () => assert.fail('不应联网') });
  assert.equal(result.serial, good.serial);
  assert.equal(result.signed, true);
  assert.equal(result.panelsChecked, false);
  assert.equal(result.updated, false);
  assert.deepEqual(result.services.map(s => s.id), good.services.map(s => s.id));
});

test('替换公钥、改动签名内容、额外无签名字段、超大封装一律拒绝', () => {
  const envelope = JSON.parse(raw);
  assert.throws(() => readSigned(raw, Buffer.from('AAAA')), /公钥/);
  assert.throws(() => readSigned(Buffer.from(JSON.stringify({ ...envelope, payload: envelope.payload + ' ' })), key), /签名/);
  assert.throws(() => readSigned(Buffer.from(JSON.stringify({ ...envelope, extra: true })), key), /封装/);
  assert.throws(() => readSigned(Buffer.alloc(262145), key), /大小/);
});

test('拒绝回退、同序号变更。支持更高序号', () => {
  assert.throws(() => isNewer(good, { ...good, serial: good.serial - 1 }), /回退/);
  assert.throws(() => isNewer(good, { ...good, sha256: 'bad' }), /相同序号/);
  assert.equal(isNewer(good, good), false);
  assert.equal(isNewer(good, { ...good, serial: good.serial + 1 }), true);
});

const content = Buffer.from(JSON.stringify({ format: 1, id: 'demo', version: '1.0.1' }));
const fake = {
  id: 'demo', version: '1.0.1', permissions: [], history: [], platforms: ['web'],
  size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
};

test('路径、版本、权限和面板大小都有约束', () => {
  for (const patch of [
    { id: '../untrusted' }, { id: 'starpost-owner' }, { version: '1.2.3#x' }, { history: [{}] },
    { platforms: ['unknown'] }, { permissions: ['extra'] }, { size: 32769 }, { sha256: 'wrong' },
  ]) assert.throws(() => checkService({ ...fake, ...patch }));
});

test('面板须同时匹配签名中的标识、版本、大小及 SHA-256', () => {
  checkPanel(fake, content);
  assert.throws(() => checkPanel({ ...fake, version: '1.2.3' }, content), /标识/);
  assert.throws(() => checkPanel(fake, Buffer.alloc(content.length)), /摘要/);
});

test('下载环节不带身份、不跟随跳转。面板错误时不会替换本地文件', async t => {
  if (!good.services.length) return t.skip('当前目录为空');
  const seen = [];
  const get = async (url, options) => {
    seen.push(url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.ok(!options.headers);
    if (url === PUBLIC_KEY_URL) return new Response(key);
    if (url === CATALOG_URL) return new Response(raw);
    assert.equal(url, panelURL(good.services[0]));
    return new Response(new Uint8Array(good.services[0].size));
  };
  await assert.rejects(verifyCatalog({ mode: 'refresh', get }), /摘要/);
  assert.equal(seen.length, 3);
  assert.deepEqual(await readFile(SNAPSHOT), raw);
});

test('HTTP 错误和超长响应会中止验证', async () => {
  await assert.rejects(verifyCatalog({ mode: 'check-online', get: async () => new Response('', { status: 503 }) }), /503/);
  await assert.rejects(verifyCatalog({ mode: 'check-online', get: async () => new Response(new Uint8Array(262145)) }), /大小/);
});
