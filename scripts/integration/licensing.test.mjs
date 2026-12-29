import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const policy = JSON.parse(readFileSync(join(root, 'licensing.json'), 'utf8'));

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'license-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = path => cpSync(join(root, path), join(dir, path));
  for (const file of ['scripts/check-licensing.mjs', 'package.json', 'LICENSE', 'CLA.md',
    'LICENSING.md', 'CONTRIBUTING.md', '.github/pull_request_template.md', 'licensing.json']) copy(file);
  for (const item of policy.components) {
    for (const file of ['package.json', 'README.md', 'LICENSE', 'LICENSES/MIT.txt',
      'LICENSES/LicenseRef-rtmhjx-Commercial.txt']) copy(join(item.path, file));
  }
  const { verifyLicenses } = await import(pathToFileURL(join(dir, 'scripts/check-licensing.mjs')));
  assert.equal(verifyLicenses().size, policy.components.length);
  return { dir, verifyLicenses, copy };
}

test('the desktop and external packages stay outside the commercial option', async t => {
  const { dir, verifyLicenses, copy } = await fixture(t);
  const setLicense = file => {
    const pkg = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    pkg.license = JSON.parse(readFileSync(join(dir, policy.components[0].path, 'package.json'))).license;
    writeFileSync(join(dir, file), JSON.stringify(pkg));
  };
  setLicense('package.json');
  assert.throws(() => verifyLicenses(), /Desktop license changed/);
  copy('package.json');
  const other = 'packages/cortico-world-starpost/package.json';
  copy(other);
  verifyLicenses();
  setLicense(other);
  assert.throws(() => verifyLicenses(), /licensing scope/);
});

test('a missing historical notice, changed CLA or recycled MIT release blocks verification', async t => {
  const { dir, verifyLicenses, copy } = await fixture(t);
  const component = policy.components.find(item => item.name === 'cortico-world-fast-cua');
  const notice = join(component.path, 'LICENSES/MIT.txt');
  writeFileSync(join(dir, notice), '');
  assert.throws(() => verifyLicenses(), /Historical MIT notice/);
  copy(notice);
  writeFileSync(join(dir, 'CLA.md'), 'new terms');
  assert.throws(() => verifyLicenses(), /CLA text changed/);
  copy('CLA.md');
  const file = join(dir, component.path, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.version = component.previousVersion;
  writeFileSync(file, JSON.stringify(pkg));
  assert.throws(() => verifyLicenses(), /relabel an existing release/);
});
