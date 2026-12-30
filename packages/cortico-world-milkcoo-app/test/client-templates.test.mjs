import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MOBILE_TEMPLATE_NAME } from '../src/apk-bootstrap.mjs';
import { clientTemplates, devicePanel, readTemplate } from '../src/client-templates.mjs';
import { clientText } from '../src/client-strings.mjs';

const panel = readFileSync(new URL('../client/DevicePanel.html', import.meta.url), 'utf8');
const companion = 'CooDock-0.6.0-beta.1-companion-debug.apk';
const workbench = 'CooDock-0.6.0-beta.1-workbench-debug.apk';

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'coodock-assets-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const root = pathToFileURL(path + sep);
  const add = (name, size = 1024 * 1024) => {
    const url = new URL(name, root);
    writeFileSync(url, '');
    truncateSync(url, size);
  };
  return { root, add, discover: () => clientTemplates(root) };
}

test('an installed Companion can connect without a desktop APK or externally hosted provisioning', t => {
  const empty = fixture(t).discover();
  const html = devicePanel(panel, empty, 'http://192.0.2.42:7811', 'zh-CN');
  assert.match(html, /手动直连/);
  assert.match(html, /http:\/\/192\.0\.2\.42:7811/);
  assert.doesNotMatch(html, /href="[^"]*(?:\.apk|\.ipa|\.zip|relay-apk)"/);
  for (const endpoint of ['http://127.0.0.1:7811', 'http://[::1]:7811', 'http://localhost:7811',
    'http://0.0.0.0:7811', 'http://invalid@192.0.2.42:7811', 'http://192.0.2.42:7811/?private']) {
    assert.ok(!devicePanel(panel, empty, endpoint).includes('<code>'), endpoint);
  }
});

test('v88 selects only its own slot, malformed inputs do not silently downgrade to a legacy client', t => {
  const { root, add, discover } = fixture(t);
  // Metadata fixtures exercise selection only. Delivery still requires a real signed APK.
  add(companion);
  assert.equal(discover().companion.current, false);
  add(MOBILE_TEMPLATE_NAME, 1);
  assert.equal(discover().companion, null);
  add(MOBILE_TEMPLATE_NAME);
  add(workbench);
  const clients = discover();
  assert.equal(clients.companion.current, true);
  assert.equal(clients.android.length, 2);
  assert.equal(clients.companion.path.href, new URL(MOBILE_TEMPLATE_NAME, root).href);
  const html = devicePanel(panel, clients, null, 'en');
  assert.match(html, /Tina Companion v88/);
  assert.match(html, /CooDock Workbench v71/);
  assert.doesNotMatch(html, /CooDock Companion v71/);
  assert.throws(() => readTemplate(clients.companion), error => error.status === 503);
  rmSync(clients.companion.path);
  assert.throws(() => readTemplate(clients.companion), error => error.status === 503);
  assert.equal(discover().companion.current, false);
});

test('device instructions follow the host locale and remain available with no download', t => {
  const empty = fixture(t).discover();
  const languages = ['zh', 'zh-Hant', 'en', 'ja', 'ko', 'fr', 'de', 'es-419', 'pt-BR', 'it', 'ru'];
  assert.equal(new Set(languages.map(code => clientText(code).manual)).size, languages.length);
  for (const code of languages) {
    const words = clientText(code);
    const html = devicePanel(panel, empty, null, code);
    assert.ok(html.includes(words.missing) && html.includes(words.manual), code);
  }
});
