import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { publisher, requestFilter } from './setup/signed-release.js';
import { checkBuild, recordBuild } from '../tina/release-artifact.mjs';

const require = createRequire(import.meta.url);
const { AppImageUpdater } = require('electron-updater/out/AppImageUpdater.js');
const { NsisUpdater } = require('electron-updater/out/NsisUpdater.js');
const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor.js');
const { authenticate, loadPolicy, manifestName, verifyArtifact } = require('../app/update-feed.cjs');
const product = require('../app/product.cjs');
const { manageUpdates, installedWindows, mountedImage, replaceAppImage } = require('../app/updater.cjs');

let root, current, cache, recovery, origin, server, run, webRequest, requests, source, steps, updater, advance;
let manifest, artifact;

/** The native downloaders run their normal cache, digest checks and cancellation. All transport is loopback. */
class LoopbackExecutor extends ElectronHttpExecutor {
  createRequest(options, respond) {
    const url = `${options.protocol}//${options.hostname}:${options.port}${options.path}`;
    if (new URL(url).origin !== origin || webRequest.blocks(url)) throw new Error('Unexpected destination');
    const req = request({ ...options, agent: false }, (response) => {
      if (webRequest.rejects(url, response.headersDistinct, response.statusCode)) {
        response.resume();
        req.destroy(new Error('Unexpected response'));
      } else respond(response);
    });
    return req;
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'tina-ota-'));
  current = join(root, 'current.AppImage');
  recovery = join(root, 'rollback');
  cache = join(root, 'app-update.yml');
  writeFileSync(current, '1.0.0');
  writeFileSync(cache, 'updaterCacheDirName: test-cache\n');
  vi.stubEnv('APPIMAGE', current);
  requests = [];
  steps = [];
  advance = 0;
  manifest = (res) => res.end(JSON.stringify(source.seal(source.release)));
  artifact = (res) => res.end(readFileSync(source.file));
  server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    const { platform, arch, file } = source.release;
    if (req.url === '/' + manifestName(platform, arch)) return manifest(res);
    if (req.url === '/' + file) return artifact(res);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  webRequest = requestFilter();
});

afterEach(async () => {
  run?.setEnabled(false);
  run = null;
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

function start(platform = 'linux', arch = 'x64', version = '1.1.0') {
  source = publisher(root, origin, { platform, arch, version });
  const Native = platform === 'linux' ? AppImageUpdater : NsisUpdater;
  updater = new Native(null, {
    version: '1.0.0', isPackaged: true, whenReady: async () => {},
    userDataPath: root, baseCachePath: root, appUpdateConfigPath: cache,
  });
  updater.logger = null;
  updater.on('error', (error) => { updater.failure = error; });
  updater.httpExecutor = new LoopbackExecutor();
  run = manageUpdates(updater, {
    tell: (step) => steps.push(step), policy: source.policy, webRequest, platform, arch, now: () => Date.now() + advance,
    install(file, release) {
      if (platform === 'linux') replaceAppImage(current, file, release, recovery);
      else copyFileSync(file, join(root, 'handed-to-nsis'));
    },
  });
  return run;
}

async function ready() {
  run.setEnabled(true);
  await expect.poll(() => ['ready', 'failed'].includes(steps.at(-1)?.phase) || !!updater.failure).toBe(true);
  if (updater.failure) throw updater.failure;
  expect(steps.at(-1)).toMatchObject({ phase: 'ready' });
}

describe('self-hosted signed updates', () => {
  it.each([['linux', 'x64'], ['win32', 'x64'], ['win32', 'arm64']])('validates the %s %s installer with its native downloader and installs once', async (platform, arch) => {
    start(platform, arch);
    expect(requests).toEqual([]);
    expect(run.hasUpdate()).toBe(false);
    await ready();
    expect(requests.map((req) => req.path)).toEqual(['/' + manifestName(platform, arch), '/' + source.release.file]);
    for (const req of requests) {
      for (const key of ['x-user-staging-id', 'authorization', 'cookie']) expect(req.headers[key]).toBeUndefined();
    }
    expect(webRequest.blocks(origin + '/' + source.release.file)).toBe(true);
    expect(run.installOnQuit()).toBe(true);
    expect(run.installOnQuit()).toBe(false);
    const installed = platform === 'linux' ? current : join(root, 'handed-to-nsis');
    expect(readFileSync(installed, 'utf8')).toBe(source.release.version);
    if (platform === 'linux') expect(readFileSync(join(recovery, 'previous.AppImage'), 'utf8')).toBe('1.0.0');
  });

  it.each(['1.0.0', '0.9.9'])('never downloads an equal or older signed release %s', async (version) => {
    start('linux', 'x64', version);
    const rejected = once(updater, 'update-not-available');
    run.setEnabled(true);
    await rejected;
    expect(requests).toHaveLength(1);
    expect(run.installOnQuit()).toBe(false);
  });

  it('keeps stable installations off the prerelease channel', async () => {
    start('linux', 'x64', '2.0.0-beta.1');
    const checked = once(updater, 'update-available');
    run.setEnabled(true);
    await checked;
    await new Promise((resolve) => setImmediate(resolve));
    expect(requests).toHaveLength(1);
    expect(steps).toEqual([]);
    expect(run.installOnQuit()).toBe(false);
  });

  it.each(['signature', 'expired', 'origin', 'product', 'architecture', 'redirect', 'oversized'])('rejects invalid metadata before any download (%s)', async (kind) => {
    start();
    manifest = (res) => {
      const release = { ...source.release };
      if (kind === 'expired') release.expires = Date.now() - 1;
      if (kind === 'product') release.app = 'io.github.rtmhjx.tina-other';
      if (kind === 'origin') release.origin = 'https://elsewhere.example';
      if (kind === 'architecture') release.arch = 'arm64';
      if (kind === 'redirect') return res.writeHead(302, { location: origin + '/other' }).end();
      if (kind === 'oversized') return res.end('x'.repeat(20_000));
      const envelope = source.seal(release);
      if (kind === 'signature') envelope.payload += '\n';
      res.end(JSON.stringify(envelope));
    };
    const failed = once(updater, 'error');
    run.setEnabled(true);
    await failed;
    expect(requests).toHaveLength(1);
    expect(steps).toEqual([]);
    expect(run.installOnQuit()).toBe(false);
  });

  it.each(['digest', 'size', 'redirect'])('rejects an invalid download (%s) and keeps the installed files', async (kind) => {
    start();
    artifact = (res) => {
      if (kind === 'redirect') return res.writeHead(302, { location: origin + '/other' }).end();
      res.end(kind === 'digest' ? '0.0.0' : 'shorter-than-expected');
    };
    run.setEnabled(true);
    await expect.poll(() => steps.at(-1)?.phase).toBe('failed');
    expect(requests).toHaveLength(2);
    expect(run.installOnQuit()).toBe(false);
    expect(readFileSync(current, 'utf8')).toBe('1.0.0');
  });

  it.each(['cache', 'policy', 'expired', 'recovery'])('revalidates on quit and preserves the previous image after a %s failure', async (kind) => {
    start();
    await ready();
    if (kind === 'cache') writeFileSync(updater.installerPath, '9.9.9');
    if (kind === 'policy') writeFileSync(source.trust, JSON.stringify({ ...source.config, origin: 'https://other.example' }));
    if (kind === 'expired') advance = 86_400_001;
    if (kind === 'recovery') writeFileSync(recovery, 'not a directory');
    expect(run.installOnQuit()).toBe(false);
    expect(run.hasUpdate()).toBe(false);
    expect(readFileSync(current, 'utf8')).toBe('1.0.0');
    expect(steps.at(-1).phase).toBe('failed');
  });

  it('aborts a stalled metadata request when consent is withdrawn', async () => {
    start();
    manifest = () => {};
    const received = once(server, 'request');
    run.setEnabled(true);
    const [, response] = await received;
    const closed = once(response, 'close');
    run.setEnabled(false);
    await closed;
    expect(steps).toEqual([null]);
    expect(run.installOnQuit()).toBe(false);
  });

  it('limits the dedicated transport to the selected file and its exact response length', async () => {
    start();
    const { file, size } = source.release;
    artifact = (res) => {
      const url = origin + '/' + file;
      expect(webRequest.blocks(url)).toBe(false);
      expect(webRequest.blocks(url, 'POST')).toBe(true);
      expect(webRequest.blocks(url + '?redirect=1')).toBe(true);
      expect(webRequest.blocks('https://other.example/' + file)).toBe(true);
      expect(webRequest.rejects(url, { 'Content-Length': [String(size)] })).toBe(false);
      expect(webRequest.rejects(url, { 'Content-Length': [String(size)], 'Content-Encoding': ['gzip'] })).toBe(true);
      expect(webRequest.rejects(url, {})).toBe(true);
      res.end(readFileSync(source.file));
    };
    await ready();
  });
});

describe('publisher trust', () => {
  it('recognizes the actual mounted application and ignores an inherited AppImage environment', () => {
    const owner = publisher(root, origin);
    const env = { APPDIR: owner.program, APPIMAGE: current };
    const executable = join(owner.program, 'desktop');
    writeFileSync(executable, 'fixture');
    expect(mountedImage(env, executable)).toMatchObject({ path: current });
    expect(mountedImage(env, owner.file)).toBeNull();
    expect(mountedImage({ APPIMAGE: current }, executable)).toBeNull();
    expect(mountedImage({ ...env, APPIMAGE: 'relative' }, executable)).toBeNull();
  });

  it('requires the Windows installer and matching product marker before offering updates', () => {
    const app = join(root, 'resources', 'app');
    mkdirSync(app, { recursive: true });
    const marker = join(app, 'tina-product');
    copyFileSync(cache, join(root, 'resources', 'app-update.yml'));
    writeFileSync(marker, product.appId + '\n');
    expect(installedWindows(root)).toBe(false);
    writeFileSync(join(root, 'Uninstall ' + product.label + '.exe'), 'test');
    expect(installedWindows(root)).toBe(true);
    writeFileSync(marker, 'io.github.rtmhjx.other\n');
    expect(installedWindows(root)).toBe(false);
  });

  function stagedRelease(platform = 'linux', arch = 'x64') {
    const { version } = require('../package.json');
    const owner = publisher(root, origin, { platform, arch, version });
    const { file, size, sha512 } = owner.release;
    const pkg = { name: product.slug, productName: product.label, version, coopanion: { channel: 'github', selfUpdate: true } };
    const packed = owner.program;
    const manifest = join(packed, 'package.json');
    const marker = join(packed, 'tina-product');
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(marker, product.appId + '\n');
    const channel = platform === 'linux' ? 'latest-linux' : arch === 'x64' ? 'latest' : 'latest-arm64';
    const metadata = join(root, channel + '.yml');
    writeFileSync(metadata, `version: ${version}\nfiles:\n  - url: ${file}\n    sha512: ${sha512}\n    size: ${size}\npath: ${file}\nsha512: ${sha512}\n`);
    const build = () => recordBuild({ platform, arch, packed, dist: root });
    return { owner, build, pkg, manifest, marker, metadata };
  }

  it.each([['linux', 'x64'], ['win32', 'x64'], ['win32', 'arm64']])(
    'binds the %s %s release to the packed product and the final builder digest', (platform, arch) => {
      const { owner, build, marker, manifest, pkg, metadata } = stagedRelease(platform, arch);
      const record = build();
      const release = owner.release;
      expect(() => checkBuild(owner.file, release)).not.toThrow();
      const original = readFileSync(record);
      for (const change of [{ app: 'other' }, { version: '0.0.0' }, { platform: 'other' }, { arch: 'other' },
        { sha512: 'wrong' }, { size: release.size + 1 }, { file: 'renamed' }, { extra: true }]) {
        writeFileSync(record, JSON.stringify({ ...JSON.parse(original), ...change }));
        expect(() => checkBuild(owner.file, release)).toThrow('OTA_BUILD_MISMATCH');
      }
      writeFileSync(record, original);
      writeFileSync(marker, 'other\n');
      expect(build).toThrow('OTA_BUILD_IDENTITY');
      writeFileSync(marker, product.appId + '\n');
      for (const change of [{ version: '0.0.0' }, { coopanion: { channel: 'portable', selfUpdate: false } }]) {
        writeFileSync(manifest, JSON.stringify({ ...pkg, ...change }));
        expect(build).toThrow('OTA_BUILD_IDENTITY');
      }
      writeFileSync(manifest, JSON.stringify(pkg));
      const yaml = readFileSync(metadata, 'utf8');
      writeFileSync(metadata, yaml.replace(release.file, 'other'));
      expect(build).toThrow('OTA_BUILD_METADATA');
      writeFileSync(metadata, yaml);
      writeFileSync(owner.file, 'x'.repeat(release.size));
      expect(build).toThrow('OTA_BUILD_DIGEST');
      expect(readFileSync(record)).toEqual(original);
    },
  );

  it('prepares exact bytes for detached signing and seals only the artifact that was signed', () => {
    const { owner, build } = stagedRelease();
    const command = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'tina', 'ota-release.mjs'), ...args], { encoding: 'utf8' });
    const prepare = () => command('prepare', origin, 'linux', 'x64', owner.release.version, new Date(owner.release.expires).toISOString(), owner.file);
    expect(prepare()).toMatchObject({ status: 1, stdout: '' });
    const record = build();
    const prepared = prepare();
    expect(prepared.status).toBe(0);
    expect(JSON.parse(prepared.stdout)).toEqual(owner.release);
    const payload = join(root, 'payload.json');
    const signature = join(root, 'payload.sig');
    writeFileSync(payload, prepared.stdout);
    writeFileSync(signature, Buffer.from(owner.seal(prepared.stdout).signature, 'base64'));
    const seal = () => command('seal', owner.trust, payload, signature, owner.file);
    const done = seal();
    expect(done.status).toBe(0);
    expect(authenticate(JSON.parse(done.stdout), owner.policy, 'linux', 'x64')).toEqual(owner.release);
    const saved = readFileSync(record);
    writeFileSync(record, JSON.stringify({ ...JSON.parse(saved), app: 'io.github.rtmhjx.other' }));
    expect(prepare()).toMatchObject({ status: 1, stdout: '' });
    expect(seal()).toMatchObject({ status: 1, stdout: '' });
    writeFileSync(record, saved);
    writeFileSync(owner.file, 'x'.repeat(owner.release.size));
    expect(prepare()).toMatchObject({ status: 1, stdout: '' });
    expect(seal()).toMatchObject({ status: 1, stdout: '' });
    writeFileSync(owner.file, owner.release.version);
    writeFileSync(payload, prepared.stdout.trim());
    expect(seal()).toMatchObject({ status: 1, stdout: '' });
  });

  it('rejects a key shipped inside the program and metadata attempting to supply a replacement key', () => {
    const owner = publisher(root, origin);
    const bundled = join(owner.program, 'trust.json');
    copyFileSync(owner.trust, bundled);
    expect(loadPolicy(bundled, owner.program)).toBeNull();
    expect(loadPolicy('trust.json', owner.program)).toBeNull();
    const other = publisher(root, origin);
    expect(() => authenticate(other.seal(other.release), owner.policy, 'linux', 'x64')).toThrow('OTA_SIGNATURE');
    expect(() => authenticate({ ...owner.seal(owner.release), key: owner.config.publicKey }, owner.policy, 'linux', 'x64')).toThrow('OTA_SIGNATURE');
    expect(() => owner.policy.check()).toThrow('OTA_POLICY_CHANGED');
  });

  it('requires the signed application, target, finite validity and exact artifact name', () => {
    const owner = publisher(root, origin);
    const invalid = [
      { app: 'other' }, { platform: 'win32' }, { file: '../update.exe' }, { sha512: '1234' }, { version: 'latest' },
      { size: -1 }, { expires: Date.now() + 31 * 86_400_000 }, { mirror: origin },
    ];
    for (const change of invalid) {
      const envelope = owner.seal({ ...owner.release, ...change });
      expect(() => authenticate(envelope, owner.policy, 'linux', 'x64')).toThrow();
    }
    writeFileSync(owner.file, '9.9.9');
    expect(() => verifyArtifact(owner.file, owner.release)).toThrow('OTA_DIGEST');
    expect(() => replaceAppImage(current, owner.file, owner.release, recovery)).toThrow('OTA_DIGEST');
    expect(existsSync(join(recovery, 'previous.AppImage'))).toBe(false);
    expect(readFileSync(current, 'utf8')).toBe('1.0.0');
  });
});
