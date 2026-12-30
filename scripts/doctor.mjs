#!/usr/bin/env node
/** Offline prerequisites and release provenance. Never opens an existing deployment. */
import { spawnSync } from 'node:child_process';
import { verifyLicenses } from './check-licensing.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const file = (...parts) => join(root, ...parts);
const json = (...parts) => JSON.parse(readFileSync(file(...parts), 'utf8'));
const lock = name => json('tina/locks', name + '.json');
const digest = value => createHash('sha256').update(value).digest('hex');
const errors = [];
const warnings = [];
const must = (ok, why) => { if (!ok) errors.push(why); };
const report = { node: process.version, packages: [], mobileTemplates: 0 };
const current = json('package.json');
const base = lock('base');
const options = new Set(process.argv.slice(2));
for (const arg of options) if (!['--json', '--require-mobile', '--require-electron'].includes(arg)) {
  throw new Error('Usage: node scripts/doctor.mjs [--json] [--require-mobile] [--require-electron]');
}

must(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node.js 24 or newer.');
const git = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, cwd: root });
report.git = git.stdout?.trim() || null;
must(git.status === 0, 'Git is required for note history and the Swarm demo.');
must(current.license === 'AGPL-3.0-only' && existsSync(file('LICENSE')), 'Missing project license.');
must(!existsSync(file('.gitmodules')), 'Tina includes Cortico directly and expects no Git submodule.');
for (const path of ['vendor/cortico/src/core', 'vendor/cortico/LICENSE', 'tina/verified/starpost-stable.json',
  'mobile/ios/MilkCoo.xcodeproj/project.pbxproj', 'mobile/android/app/build.gradle', 'mobile/coolink-ffa/sources.json']) {
  must(existsSync(file(path)), 'Missing ' + path);
}
must(json('vendor/cortico/package.json').version === base.framework.version, 'Cortico version mismatch.');

const licensed = verifyLicenses();
const items = [...lock('series'), ...lock('community').components, base.mobileWorld, base.advisory, base.step5, base.fastCua];
for (const item of items) {
  const dir = item.directory || 'packages/' + item.name;
  const manifest = json(dir, 'package.json');
  const policy = licensed.get(dir);
  // Source locks identify the imported release. The candidate carries a separate version and license.
  const matches = policy
    ? item.version === policy.previousVersion && item.license === 'MIT'
    : manifest.version === item.version && manifest.license === item.license;
  must(manifest.name === item.name && matches, 'Version or license mismatch in ' + dir);
  must(existsSync(file(dir, 'LICENSE')), 'Missing license in ' + dir);
  const entry = manifest.main;
  must(entry && existsSync(file(dir, entry)), 'Missing entry in ' + dir);
  if (manifest.cortico) {
    must(manifest.cortico.kind === 'world' && manifest.cortico.api === 6, 'Cortico World API mismatch in ' + dir);
    must(existsSync(file(dir, manifest.cortico.describe || 'describe.json')), 'Missing World description in ' + dir);
  }
  report.packages.push(item.name + '@' + manifest.version);
}
for (const [name, spec] of Object.entries(current.dependencies)) {
  if (spec !== 'workspace:*') continue;
  const linked = file('node_modules', name);
  must(existsSync(linked) && realpathSync(linked) === realpathSync(file('packages', name)), 'Local workspace link missing for ' + name + '. Run pnpm install --frozen-lockfile.');
}
const adapter = 'packages/cortico-world-milkcoo-app/src/vendor/coodock-auth-adapter';
for (const entry of json(adapter, 'UPSTREAM.json').files) {
  const original = entry.source === 'auth-adapter/LICENSE' ? 'auth-adapter/LICENSES/MIT.txt' : entry.source;
  for (const candidate of [file('packages', original), file(adapter, entry.file)]) {
    must(digest(readFileSync(candidate)) === entry.sha256, 'CooDock adapter mismatch for ' + entry.file);
  }
}
const pnpm = file('node_modules/pnpm/package.json');
must(existsSync(pnpm) && 'pnpm@' + JSON.parse(readFileSync(pnpm)).version === current.packageManager,
  'Install the package manager pinned in package.json and run pnpm install --frozen-lockfile.');
try {
  // Importing Electron tries to download it on the spot. Inspect its path marker instead.
  const entry = readFileSync(file('node_modules/electron/path.txt'), 'utf8').trim();
  const path = join(process.env.ELECTRON_OVERRIDE_DIST_PATH || file('node_modules/electron/dist'), entry);
  report.electron = Boolean(entry) && existsSync(path) && statSync(path).isFile();
} catch { report.electron = false; }
if (!report.electron) (options.has('--require-electron') ? errors : warnings).push('GUI runtime absent. Run pnpm run setup:electron to enable the desktop.');
const mobile = lock('coodock');
must(mobile.name === base.mobileWorld.name && mobile.version === base.mobileWorld.version, 'CooDock lock mismatch.');
for (const asset of mobile.assets) {
  const path = file(base.mobileWorld.directory, asset.path);
  if (!existsSync(path)) continue;
  if (statSync(path).size === asset.size && digest(readFileSync(path)) === asset.sha256) report.mobileTemplates++;
  else errors.push('Template differs from the lock. Back up any local change before restoring ' + asset.path);
}
if (report.mobileTemplates !== mobile.assets.length) {
  (options.has('--require-mobile') ? errors : warnings).push('Phone templates are incomplete. Restore with pnpm run assets:mobile.');
}
if (options.has('--json')) console.log(JSON.stringify({ ok: !errors.length, ...report, warnings, errors }, null, 2));
else {
  console.log(current.productName + ' ' + current.version + ' · Node ' + report.node + ' · ' + (report.git || 'no Git'));
  console.log(report.packages.join('\n'));
  console.log('Cortico ' + base.framework.version + ' · GUI ' + (report.electron ? 'ready' : 'optional') + ' · mobile templates ' + report.mobileTemplates + '/' + mobile.assets.length);
  for (const w of warnings) console.log('Optional · ' + w);
  for (const e of errors) console.error('Error · ' + e);
  if (!errors.length) console.log('Offline checks passed.');
}
if (errors.length) process.exitCode = 1;
