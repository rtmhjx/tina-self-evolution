/** Restore mobile templates or install the unmodified, separately distributed Avatar Workshop. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { spawn } from 'node:child_process';
import product from '../app/product.cjs';
import { claimData } from '../app/product-data.cjs';
import { once } from 'node:events';

const root = fileURLToPath(new URL('../', import.meta.url));
const [kind, ...args] = process.argv.slice(2);
if (!['mobile', 'workshop'].includes(kind)) throw new Error('Specify mobile or workshop');
const options = {};
while (args.length) {
  const flag = args.shift();
  if (!['--archive', '--data', '--portable'].includes(flag) || !args.length) throw new Error('Unknown or incomplete argument: ' + flag);
  options[flag] = resolve(args.shift());
}
const mobile = kind === 'mobile';
if (mobile && (options['--portable'] || options['--data'])) throw new Error('The mobile command only accepts --archive.');
const portable = options['--portable'];
const application = portable ? join(portable, 'resources/app') : root;
if (portable) {
  const pkg = JSON.parse(readFileSync(join(application, 'package.json'), 'utf8'));
  if (pkg.name !== product.slug || pkg.productName !== product.label || pkg.coopanion?.channel !== 'portable') {
    throw new Error(`Expected an unpacked ${product.label} portable directory`);
  }
}
const lock = JSON.parse(readFileSync(join(root, 'tina/locks', mobile ? 'coodock.json' : 'avatar-workshop.json'), 'utf8'));
const digest = (data, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(data).digest(encoding);
const url = new URL(lock.url);
if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password) throw new Error('Unexpected release URL');
const maxSize = mobile ? 110_000_000 : 1_000_000;
async function download() {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error('npm registry: HTTP ' + res.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxSize) throw new Error('Package too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const dir = join(root, 'packages', lock.name);
const matches = a => existsSync(join(dir, a.path)) && digest(readFileSync(join(dir, a.path))) === a.sha256;
if (mobile && !options['--archive'] && lock.assets.every(matches)) {
  console.log('CooDock templates already match the lock.');
} else {
  const data = options['--archive'] ? readFileSync(options['--archive']) : await download();
  if (data.length > maxSize || 'sha512-' + digest(data, 'sha512', 'base64') !== lock.integrity) throw new Error('Release integrity mismatch for ' + lock.name);
  if (mobile) {
    const wanted = new Map(lock.assets.map(a => ['package/' + a.path, a]));
    const files = new Map();
    const { extract } = await import('tar-stream');
    const tar = extract();
    const unpack = pipeline(Readable.from([data]), createGunzip(), tar);
    const collect = async () => {
      for await (const entry of tar) {
        const a = wanted.get(entry.header.name);
        if (!a) { entry.resume(); continue; }
        if (!/^client\/[a-zA-Z0-9._-]+$/.test(a.path) || files.has(a.path) || entry.header.type !== 'file' || entry.header.size !== a.size) {
          throw new Error('Invalid mobile template in release');
        }
        const chunks = [];
        for await (const b of entry) chunks.push(b);
        const file = Buffer.concat(chunks);
        if (digest(file) !== a.sha256) throw new Error('Mobile template mismatch: ' + a.path);
        files.set(a.path, file);
      }
    };
    await Promise.all([unpack, collect()]);
    if (files.size !== wanted.size) throw new Error('Release is missing required templates');
    for (const a of lock.assets) {
      if (existsSync(join(dir, a.path)) && !matches(a)) throw new Error('Refusing to overwrite local template ' + a.path);
    }
    for (const [name, bytes] of files) {
      const path = join(dir, name);
      if (!existsSync(path)) writeFileSync(path, bytes, { flag: 'wx' });
    }
    console.log('Verified CooDock release templates: ' + files.size);
  } else {
    if (digest(data) !== lock.sha256) throw new Error('Avatar Workshop release mismatch');
    const dataRoot = resolve(options['--data'] || process.env.CORTICO_COMPANION_DATA || (portable ? join(portable, 'data') : join(root, 'build/data')));
    claimData(dataRoot);
    const pnpm = join(application, 'node_modules/pnpm/bin/pnpm.cjs');
    const payload = join(application, 'build/builtin-packages');
    if (!existsSync(join(payload, 'index.json'))) throw new Error('Run pnpm run build:cortico before installing Workshop.');
    const env = { ...process.env, CI: 'true',
      ...(portable ? { pnpm_config_node_linker: 'hoisted' } : {}),
      pnpm_config_store_dir: join(dataRoot, 'pnpm', 'store'),
      pnpm_config_cache_dir: join(dataRoot, 'pnpm', 'cache'),
      pnpm_config_state_dir: join(dataRoot, 'pnpm', 'state'),
    };
    const extensions = join(resolve(dataRoot), 'extensions');
    const pkgFile = join(extensions, 'package.json');
    const archive = join(extensions, 'local', lock.name + '-' + lock.version + '.tgz');
    const dependency = 'file:local/' + lock.name + '-' + lock.version + '.tgz';
    const installed = existsSync(pkgFile) && JSON.parse(readFileSync(pkgFile, 'utf8')).dependencies?.[lock.name];
    if (installed && installed !== dependency) throw new Error('Existing Workshop installation detected, refusing to replace it');
    mkdirSync(dirname(archive), { recursive: true });
    for (const [target, contents] of [
      [pkgFile, JSON.stringify({ name: 'cortico-extensions', private: true, dependencies: {} })],
      [join(extensions, 'pnpm-workspace.yaml'), ''],
      [archive, data],
    ]) if (!existsSync(target)) writeFileSync(target, contents, { flag: 'wx' });
    if (digest(readFileSync(archive)) !== lock.sha256) throw new Error('Unexpected local archive, will not install');
    // Seed the provider before installing the optional tarball. Otherwise a new deployment
    // would try to resolve the provider and its SDKs remotely on first launch.
    const { installBuiltinPackages, serveRegistry, readPayload } = await import('../core/builtin-packages.ts');
    const builtins = await installBuiltinPackages({ dir: extensions, payload, pnpm, env });
    if (!builtins.has('cortico-provider-coo')) throw new Error('The bundled Coo provider could not be installed.');
    const manifest = readPayload(payload);
    const listed = Object.keys(JSON.parse(readFileSync(pkgFile, 'utf8')).dependencies || {});
    // pnpm resolves all dependencies again on add. The isolated registry serves every
    // packaged SDK, and the Workshop archive carries its own bundled dependencies.
    const local = listed.every(n => n === lock.name || manifest.packages.some(p => p.name === n));
    const registry = local ? await serveRegistry(payload, manifest) : null;
    try {
      const args = [pnpm, 'add', dependency, '--ignore-scripts', '--save-exact', '--fetch-retries=0'];
      if (registry) {
        args.push('--registry=' + registry.origin + '/');
        env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost';
      } else args.push('--prefer-offline');
      const child = spawn(process.execPath, args, { cwd: extensions, stdio: 'inherit', env, windowsHide: true });
      const [code] = await once(child, 'close');
      if (code !== 0) throw new Error('Workshop installation failed');
    } finally {
      if (registry) await registry.close();
    }
    const installedPackage = JSON.parse(readFileSync(join(extensions, 'node_modules', lock.name, 'package.json'), 'utf8'));
    if (installedPackage.version !== lock.version || installedPackage.name !== lock.name) throw new Error('Unexpected Workshop package');
    console.log('Verified ' + lock.name + '@' + lock.version + '. Restart Tina to load the extension.');
  }
}
