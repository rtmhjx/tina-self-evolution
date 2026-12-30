// Keep the offline reviewer installable without the Cortico World.
// Only a maintainer invoking --write against a reviewed source updates files.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [mode, source, ...extra] = process.argv.slice(2);
if (!['--check', '--write'].includes(mode) || !source || extra.length) {
  throw new Error('Usage: node scripts/sync-step4.mjs --check|--write <cortico-world-step4-advisory directory>');
}
const read = (dir, path) => readFileSync(join(dir, path), 'utf8').replaceAll('\r\n', '\n');
const upstream = JSON.parse(read(source, 'package.json'));
const local = JSON.parse(read(root, 'package.json'));
assert.equal(upstream.name, 'cortico-world-step4-advisory');
assert.equal(upstream.version, local.version, 'Expected the matching Step 4 release');
assert.equal(upstream.license, local.license);
assert.equal(read(root, 'LICENSE'), read(source, 'LICENSE'));
const files = [
  'src/core.mjs', 'src/evidence.mjs', 'src/review.mjs', 'src/review.d.mts',
  'LICENSES/MIT.txt', 'LICENSES/LicenseRef-rtmhjx-Commercial.txt',
  'LICENSES/step45/MIT.txt', 'LICENSES/step45/LicenseRef-rtmhjx-Commercial.txt',
];
for (const file of files) {
  const content = read(source, file);
  const target = file.replace('/', '/step4/');
  if (mode === '--write') {
    mkdirSync(dirname(join(root, target)), { recursive: true });
    writeFileSync(join(root, target), content);
  }
  assert.ok(read(root, target) === content, 'Step 4 source drift in ' + target);
}
console.log('Verified Step 4 reviewer and notices against ' + upstream.name + '@' + upstream.version);
