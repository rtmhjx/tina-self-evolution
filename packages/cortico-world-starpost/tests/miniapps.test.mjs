// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';
import { h } from '../../../console/base/ui/dom.ts';
import { input } from '../../../console/base/ui/fields.ts';
import { sheet, msgline, button, rowbar } from '../../../console/base/ui/sheet.ts';
import { readSigned, SNAPSHOT, KEY_FILE } from '../../../tina/verified/verify.mjs';
import { verifyEmbeddedCatalog } from '../src/console/miniapps.ts';
import bundle from '../dist/console.js';

const [snapshot, key] = await Promise.all([readFile(SNAPSHOT), readFile(KEY_FILE)]);
const { starpost } = JSON.parse(await readFile(new URL('../../../tina/locks/ffa-public.json', import.meta.url), 'utf8'));
const signed = readSigned(snapshot, key);
const spki = key.toString('utf8').trim();
const catalog = JSON.parse(snapshot.toString('utf8'));
const entries = signed.services.filter(item => item.platforms.includes('web'));
const names = entries.map(item => item.name + ' ' + item.version);

test('the browser and Node verify the same signed directory offline', async () => {
  const result = await verifyEmbeddedCatalog(catalog, spki);
  assert.equal(result.serial, signed.serial);
  assert.deepEqual(result.names, names);
  await assert.rejects(verifyEmbeddedCatalog({ ...catalog, payload: catalog.payload + ' ' }, spki), /signature/);
  await assert.rejects(verifyEmbeddedCatalog({ ...catalog, signature: catalog.signature.slice(4) }, spki), /signature/);
});

test('the distributed viewer renders the signed versions before sign-in and links only to the public host', { timeout: 10000 }, async t => {
  const dom = new JSDOM('<main></main>');
  const { document, AbortController, MutationObserver } = dom.window;
  const root = document.querySelector('main');
  const controller = new AbortController();
  const { signal } = controller;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
  t.after(() => {
    controller.abort();
    dom.window.close();
    if (original) Object.defineProperty(globalThis, 'matchMedia', original);
    else delete globalThis.matchMedia;
  });
  globalThis.matchMedia = () => Object.assign(new dom.window.EventTarget(), { matches: false });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async () => { requests.push('fetch'); throw Error('offline'); });
  const memo = { get: (_, fallback) => fallback, set() {} };
  const ui = {
    h: h.bind(null, document), sheet: sheet.bind(null, document),
    msgline: msgline.bind(null, document), rowbar: rowbar.bind(null, document),
    input: input.bind(null, document, signal), button: button.bind(null, document, signal),
  };
  const unexpected = [];
  const invoke = async method => {
    if (method === 'status') return { registered: false, botId: null };
    if (method === 'hubStatus') return { mode: 'local' };
    if (method === 'mobileLoginInfo') return { botId: '', credential: '' };
    unexpected.push(method);
    throw Error(method);
  };
  await bundle.panels.viewer.mount({ language: 'zh', root, signal, ui, memo, invoke, interval() {} });
  const status = root.querySelector('.sp-catalog[role=status]');
  assert.ok(status);
  if (!status.textContent) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('verification timeout')), 5000);
    const observer = new MutationObserver(() => { clearTimeout(timer); observer.disconnect(); resolve(); });
    observer.observe(status, { childList: true });
  });
  assert.ok(status.textContent.includes('#' + signed.serial));
  for (const label of names) assert.ok(status.textContent.includes(label), 'Run npm run build:console to embed the current catalog');
  const links = [...root.querySelectorAll('.sp-links > a')];
  assert.ok(links.some(link => link.href === starpost.web.app.url));
  assert.ok(links.some(link => link.href === starpost.homepage.url));
  const apk = links.find(link => link.download === 'starpost-android.apk');
  assert.ok(apk);
  assert.equal(apk.href, starpost.clientDownloads.android.url);
  assert.ok(apk.textContent.includes(starpost.clientDownloads.android.version));
  for (const link of links) {
    assert.equal(link.protocol, 'https:');
    assert.equal(link.target, '_blank');
    assert.ok(link.relList.contains('noopener') && link.relList.contains('noreferrer'));
    assert.equal(link.search + link.hash + link.username + link.password, '');
  }
  assert.deepEqual(unexpected, []);
  assert.deepEqual(requests, []);
  assert.equal(root.querySelector('iframe,script'), null);
});

test('the self-hosted drawer keeps its local game controls and uses a separate official session', async t => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'https://host.example/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const requests = [];
  dom.window.fetch = async () => { requests.push('fetch'); throw Error('offline'); };
  new Script(script, { filename: 'web/app.js' }).runInContext(dom.getInternalVMContext());
  const { document } = dom.window;
  const apk = document.querySelector('.hero-actions a[download], .hero-actions a[href$=".apk"]');
  assert.equal(apk.href, starpost.clientDownloads.android.url);
  document.querySelector('#mini-apps').click();
  const drawer = document.querySelector('.mini-app-drawer');
  const link = drawer.querySelector('a');
  assert.equal(link.href, starpost.web.app.url);
  assert.equal(link.target, '_blank');
  assert.ok(link.relList.contains('noopener') && link.relList.contains('noreferrer'));
  for (const id of ['werewolf', 'mystery']) {
    const service = entries.find(item => item.id === id);
    if (service) assert.ok([...drawer.querySelectorAll('button')].some(button => button.textContent.includes(service.name)));
  }
  assert.equal(drawer.querySelector('iframe'), null);
  assert.deepEqual(requests, []);
});
