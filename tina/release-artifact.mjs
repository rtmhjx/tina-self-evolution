/** Keep the builder's product identity with the final signed file through offline publication.
 * The private record catches mixed build outputs. Only the publisher's signature grants trust. */
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import product from '../app/product.cjs';
import feed from '../app/update-feed.cjs';

const require = createRequire(import.meta.url);
const { version } = require('../package.json');
const buildPath = artifact => artifact + '.build.json';

function read(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('OTA_BUILD_RECORD');
  return readFileSync(file, 'utf8');
}

function fields({ app, platform, arch, version, file, size, sha512 }) {
  return { app, platform, arch, version, file, size, sha512 };
}

/** Run only after electron-builder has completed platform signing. Its original
 * update metadata binds the artifact name to the digest taken during that build. */
export function recordBuild({ platform, arch, packed, dist }) {
  const file = feed.artifactName(platform, arch, version);
  const artifact = join(dist, file);
  const pkg = JSON.parse(read(join(packed, 'package.json')));
  if (product.productOf(pkg).appId !== product.appId || pkg.version !== version
    || pkg.coopanion?.channel !== 'github' || pkg.coopanion.selfUpdate !== true
    || read(join(packed, 'tina-product')) !== product.appId + '\n') throw new Error('OTA_BUILD_IDENTITY');

  // Resolve the YAML parser from the pinned builder only at build time. A
  // separate signing machine can check the record with Node alone.
  const builder = createRequire(require.resolve('electron-builder'));
  const { load, JSON_SCHEMA } = createRequire(builder.resolve('app-builder-lib'))('js-yaml');
  const channel = platform === 'linux' ? 'latest-linux' : arch === 'arm64' ? 'latest-arm64' : 'latest';
  const metadata = load(read(join(dist, channel + '.yml')), { schema: JSON_SCHEMA });
  const matches = metadata?.files?.filter(entry => entry.url === file);
  if (metadata?.version !== version || matches?.length !== 1
    || !Number.isSafeInteger(matches[0].size)) throw new Error('OTA_BUILD_METADATA');
  const { size, sha512 } = feed.measure(artifact, matches[0].size);
  if (matches[0].sha512 !== sha512 || (metadata.path === file && metadata.sha512 !== sha512)) {
    throw new Error('OTA_BUILD_DIGEST');
  }

  const record = fields({ app: product.appId, platform, arch, version, file, size, sha512 });
  const stage = mkdtempSync(join(dist, '.build-record-'));
  try {
    const next = join(stage, 'record');
    writeFileSync(next, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    renameSync(next, buildPath(artifact));
  } finally { rmSync(stage, { recursive: true, force: true }); }
  return buildPath(artifact);
}

/** The caller has already measured the file or authenticated the exact signed
 * release. Check that it still describes the same local build before publishing. */
export function checkBuild(artifact, release) {
  const expected = fields(release);
  const actual = JSON.parse(read(buildPath(artifact)));
  if (release.app !== product.appId || release.version !== version
    || release.file !== basename(artifact) || release.file !== feed.artifactName(release.platform, release.arch, version)
    || !actual || Object.keys(actual).length !== Object.keys(expected).length
    || Object.keys(expected).some(key => actual[key] !== expected[key])) throw new Error('OTA_BUILD_MISMATCH');
}
