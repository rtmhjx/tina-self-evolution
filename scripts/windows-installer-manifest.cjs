// Hashes the final Windows payload, including the executable after resource editing.
const { createHash } = require('node:crypto');
const { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { appId, label, slug, productOf } = require('../app/product.cjs');
const release = require('../package.json');

// Resolve the same names that electron-builder's common.nsh gives the two executables.
const executable = label + '.exe';
const filenames = new Map([
  ['${APP_EXECUTABLE_FILENAME}', executable],
  ['${UNINSTALL_FILENAME}', 'Uninstall ' + executable],
]);

function checkIdentity(appOutDir, info) {
  const resources = join(appOutDir, 'resources');
  const staged = JSON.parse(readFileSync(join(resources, 'app', 'package.json'), 'utf8'));
  const owner = readFileSync(join(resources, 'app', 'tina-product'), 'utf8');
  if (productOf(staged).appId !== appId || owner !== appId + '\n' || staged.version !== release.version
      || staged.coopanion?.channel !== 'github' || staged.coopanion?.selfUpdate !== true) {
    throw new Error('Wrong product, version or channel in the Windows installer');
  }
  // The updater shares a native cache with the installer. Its directory derives from the package slug.
  const cache = slug + '-updater';
  const config = readFileSync(join(resources, 'app-update.yml'), 'utf8');
  const fields = [...config.matchAll(/^updaterCacheDirName:\s*(\S+)[ \t]*\r?$/gm)];
  if (fields.length !== 1 || fields[0][1] !== cache || (info && (info.id !== appId || info.name !== slug
      || info.productFilename !== label || info.version !== release.version || info.updaterCacheDirName !== cache))) {
    throw new Error('Windows builder settings do not match the packaged product');
  }
}

module.exports = ({ appOutDir, electronPlatformName, targets, packager }) => {
  if (electronPlatformName !== 'win32' || !targets.some(({ name }) => name === 'nsis')) return;
  checkIdentity(appOutDir, packager?.appInfo);

  // electron-builder leaves the version marker in its staging directory for a cached Electron zip.
  // Drop the pinned runtime's marker here so the uninstaller never owns a generic file named "version".
  const marker = join(appOutDir, 'version');
  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === release.devDependencies.electron) {
    unlinkSync(marker);
  }
  const ownership = readFileSync(join(__dirname, '..', 'installer', 'program-files.nsh'), 'utf8');
  const owned = new Set([...ownership.matchAll(/^\s+!insertmacro \$\{OP\} "([^"]+)"$/gm)].map(([, name]) => filenames.get(name) ?? name));
  const manifest = new Map();
  function collect(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!prefix && !owned.has(entry.name)) throw new Error(`Unmanaged installer payload entry: ${entry.name}`);
      const path = join(dir, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) collect(path, relative + '\\');
      else if (entry.isFile()) manifest.set(relative, createHash('sha256').update(readFileSync(path)).digest('hex'));
      else throw new Error(`Unsupported installer payload entry: ${relative}`);
    }
  }
  collect(appOutDir, '');
  for (const required of [
    executable,
    'tina-swarm.cmd',
    'resources\\app-update.yml',
    'resources\\app\\package.json',
    'resources\\app\\tina-product',
    'resources\\app\\core\\boot.ts',
    'resources\\app\\scripts\\swarm.mjs',
    'resources\\app\\node_modules\\tsx\\dist\\loader.mjs',
  ]) {
    if (!manifest.has(required)) throw new Error(`Missing installer payload entry: ${required}`);
  }
  const lines = [...manifest].map(([path, hash]) => {
    const line = `${hash} ${path}`;
    // FileReadUTF16LE needs room for CRLF and a terminator in the NSIS string buffer.
    if (line.length + 2 >= 1024) throw new Error(`NSIS manifest line exceeds the string limit: ${path}`);
    return line;
  });
  writeFileSync(join(appOutDir, 'coopanion-payload.sha256'), '\uFEFF' + [...lines, 'END', ''].join('\r\n'), 'utf16le');
};
