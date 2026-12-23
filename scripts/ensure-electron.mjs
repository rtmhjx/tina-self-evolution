#!/usr/bin/env node
/** Install the pinned desktop runtime. No access to deployment data or browser profiles. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { archive: { type: 'string' } } });
const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const pkgPath = require.resolve('electron/package.json');
const dir = dirname(pkgPath);
const { version } = require(pkgPath);
if (version !== require('../package.json').devDependencies.electron) throw new Error('Run pnpm install --frozen-lockfile first.');
const filename = 'electron-v' + version + '-' + process.platform + '-' + process.arch + '.zip';
const expected = require(join(dir, 'checksums.json'))[filename];
if (!expected) throw new Error('No pinned Electron release for ' + filename);
const exe = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const dist = join(dir, 'dist');
const pathFile = join(dir, 'path.txt');
const valid = folder => existsSync(join(folder, exe)) && existsSync(join(folder, 'version')) &&
  readFileSync(join(folder, 'version'), 'utf8').trim().replace(/^v/, '') === version;
const verify = path => {
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== expected) {
    throw new Error('Electron archive does not match the pinned SHA-256 for ' + filename);
  }
};
const cache = join(root, 'build/cache', filename);
const provided = values.archive ? resolve(values.archive) : undefined;
if (provided) verify(provided);
if (!valid(dist) && !provided && !existsSync(cache)) {
  // Prefer Electron's own supported installer and its shared cache.
  const env = { ...process.env };
  for (const name of ['ELECTRON_OVERRIDE_DIST_PATH', 'electron_use_remote_checksums', 'npm_config_electron_use_remote_checksums']) delete env[name];
  const installation = spawnSync(process.execPath, ['--use-system-ca', '--use-env-proxy', join(dir, 'install.js')], {
    stdio: 'inherit', env, timeout: 240_000, windowsHide: true,
  });
  if (installation.status !== 0 && !valid(dist)) {
    console.log('Retrying the official release with curl and the package’s pinned SHA-256.');
    mkdirSync(dirname(cache), { recursive: true });
    const partial = cache + '.' + process.pid;
    try {
      const url = 'https://github.com/electron/electron/releases/download/v' + version + '/' + filename;
      const download = spawnSync('curl', ['--fail', '--show-error', '--silent', '--location', '--retry', '2',
        '--proto', '=https', '--connect-timeout', '20', '--max-time', '480', '--output', partial, url],
      { stdio: 'inherit', windowsHide: true });
      if (download.status !== 0) throw download.error ?? new Error('Pass the official release zip using --archive.');
      verify(partial);
      renameSync(partial, cache);
    } finally {
      rmSync(partial, { force: true });
    }
  }
}
if (!valid(dist)) {
  if (existsSync(dist)) throw new Error('An incomplete dist directory exists. Reinstall the Electron dependency in a clean checkout.');
  const zip = provided || cache;
  verify(zip);
  const { extract } = createRequire(pkgPath)('@electron-internal/extract-zip');
  const temp = mkdtempSync(join(dir, '.tina-extract-'));
  try {
    await extract(zip, { dir: temp });
    if (!valid(temp)) throw new Error('Electron installation is incomplete.');
    renameSync(temp, dist);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (!existsSync(pathFile) || readFileSync(pathFile, 'utf8') !== exe) writeFileSync(pathFile, exe);
console.log('Electron ' + version + ' · ' + process.platform + '-' + process.arch + ' ready');
