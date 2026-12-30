import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import installerEvents from '../app/installer-events.cjs';
import writePayload from '../scripts/windows-installer-manifest.cjs';
import product from '../app/product.cjs';

const { takeInstallerFailure } = installerEvents;
let root;
let program;
let marker;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'coo-install-failure-'));
  program = join(root, '安装目录');
  marker = join(program, 'data', 'logs', 'last-update-error.txt');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const project = createRequire(import.meta.url)('../package.json');
const launcher = readFileSync(join(process.cwd(), 'installer', 'tina-swarm.cmd'));
function stageInstaller(edition, hook = writePayload) {
  const { slug, label, appId } = edition;
  const packed = {
    name: slug, productName: label, version: project.version,
    coopanion: { channel: 'github', selfUpdate: true },
  };
  const appInfo = { id: appId, name: slug, productFilename: label, version: packed.version, updaterCacheDirName: slug + '-updater' };
  const put = (name, content) => {
    const file = join(program, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  for (const name of [
    label + '.exe', 'resources/app/core/boot.ts', 'resources/app/scripts/swarm.mjs',
    'resources/app/node_modules/tsx/dist/loader.mjs',
  ]) put(name, name);
  put('resources/app/package.json', JSON.stringify(packed));
  put('resources/app/tina-product', appId + '\n');
  put('resources/app-update.yml', 'updaterCacheDirName: ' + appInfo.updaterCacheDirName + '\n');
  const build = (target = 'nsis') => hook({
    appOutDir: program, electronPlatformName: 'win32', targets: [{ name: target }], packager: { appInfo },
  });
  return { put, packed, appInfo, build, manifest: join(program, 'coopanion-payload.sha256') };
}

it('owns and hashes the launcher, packaged identity and both Swarm entry points', () => {
  const { build, put, manifest } = stageInstaller(product);
  expect(() => build()).toThrow('Missing installer payload entry: tina-swarm.cmd');
  put('tina-swarm.cmd', launcher);
  const marker = join(program, 'version');
  writeFileSync(marker, 'unrelated');
  expect(() => build()).toThrow('Unmanaged installer payload entry: version');
  expect(readFileSync(marker, 'utf8')).toBe('unrelated');
  writeFileSync(marker, project.devDependencies.electron);
  build();
  const contents = readFileSync(manifest, 'utf16le');
  expect(contents).toContain(createHash('sha256').update(launcher).digest('hex') + ' tina-swarm.cmd\r\n');
  for (const file of ['scripts\\swarm.mjs', 'package.json', 'tina-product']) {
    expect(contents).toContain(` resources\\app\\${file}\r\n`);
  }
});

const editions = [
  { name: 'tina-self-evolution', productName: 'Tina Self Evolution' },
  { name: 'tina-learning', productName: 'Tina Learning' },
  { name: 'tina-personal', productName: 'Tina Personal' },
];
it.each(editions)('builds only the matching $name installer in each independent checkout', (metadata) => {
  // The hook and its product module read the source checkout, independently of the staged copy.
  for (const name of ['scripts/windows-installer-manifest.cjs', 'app/product.cjs', 'installer/program-files.nsh']) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    copyFileSync(join(process.cwd(), name), join(root, name));
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...project, ...metadata }));
  const hook = createRequire(import.meta.url)(join(root, 'scripts/windows-installer-manifest.cjs'));
  const edition = product.productOf(metadata);
  const { put, packed, appInfo, build, manifest } = stageInstaller(edition, hook);
  put('tina-swarm.cmd', launcher);
  for (const other of editions.filter(item => item !== metadata)) {
    put('resources/app/package.json', JSON.stringify({ ...packed, ...other }));
    expect(() => build()).toThrow('Wrong product');
    put('resources/app/package.json', JSON.stringify(packed));
    put('resources/app/tina-product', product.productOf(other).appId + '\n');
    expect(() => build()).toThrow('Wrong product');
    put('resources/app/tina-product', edition.appId + '\n');
    put('resources/app-update.yml', 'updaterCacheDirName: ' + other.name + '-updater\n');
    expect(() => build()).toThrow('Windows builder settings');
    put('resources/app-update.yml', 'updaterCacheDirName: ' + appInfo.updaterCacheDirName + '\n');
    appInfo.id = product.productOf(other).appId;
    expect(() => build()).toThrow('Windows builder settings');
    appInfo.id = edition.appId;
  }
  expect(existsSync(manifest)).toBe(false);
  build();
  expect(readFileSync(manifest, 'utf16le')).toContain(' ' + edition.label + '.exe\r\n');
});

it('a portable copy cannot be sealed as an installer, even if its executable matches', () => {
  const { build, put, packed, manifest } = stageInstaller(product);
  put('tina-swarm.cmd', launcher);
  put('resources/app/package.json', JSON.stringify({ ...packed, coopanion: { channel: 'portable', selfUpdate: false } }));
  build('zip');
  expect(existsSync(manifest)).toBe(false);
  expect(() => build()).toThrow('Wrong product');
  put('resources/app/package.json', JSON.stringify({ ...packed, version: packed.version + '.wrong' }));
  expect(() => build()).toThrow('Wrong product');
  put('resources/app/package.json', JSON.stringify(packed));
  put('resources/app/tina-product', product.appId + '\nextra\n');
  expect(() => build()).toThrow('Wrong product');
  expect(existsSync(manifest)).toBe(false);
});

/** The record as update.nsh writes it: UTF-16 LE with a BOM, CRLF lines. */
function record(owner, version, fields = [product.appId]) {
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(join(program, 'data', '.tina-product'), product.appId + '\n');
  writeFileSync(marker, Buffer.from('\uFEFF' + [owner, version, ...fields, ''].join('\r\n'), 'utf16le'));
}

it('reports a quiet update failure once for this directory and product', () => {
  record(program.toUpperCase(), '1.2.3');
  expect(takeInstallerFailure(program)).toEqual({ version: '1.2.3', logFile: join(dirname(marker), 'installer.log') });
  expect(existsSync(marker)).toBe(false);
  expect(takeInstallerFailure(program)).toBeNull();
});

it('leaves notices from another directory, product or deployment untouched', () => {
  function preserved() {
    const before = readFileSync(marker);
    expect(takeInstallerFailure(program)).toBeNull();
    expect(readFileSync(marker)).toEqual(before);
  }
  record(join(root, 'other copy'), '2.3.4');
  preserved();
  record(program, '2.3.4', ['another-product']);
  preserved();
  record(program, '2.3.4', [product.appId, 'unexpected']);
  preserved();
  record(program, '2.3.4');
  writeFileSync(join(program, 'data', '.tina-product'), 'another-product\n');
  preserved();
});

it('only the original product consumes two-line notices from its old installer', () => {
  record(program, '1.2.3', []);
  if (product.base) {
    expect(takeInstallerFailure(program)?.version).toBe('1.2.3');
    expect(existsSync(marker)).toBe(false);
  } else {
    expect(takeInstallerFailure(program)).toBeNull();
    expect(existsSync(marker)).toBe(true);
  }
});
