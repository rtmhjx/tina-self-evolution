import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { inspectNeutralApk, MOBILE_TEMPLATE_NAME, MOBILE_TEMPLATE_MAX_BYTES } from '../packages/cortico-world-milkcoo-app/src/apk-bootstrap.mjs';

export { MOBILE_TEMPLATE_NAME, MOBILE_TEMPLATE_MAX_BYTES };

// Pins come from aapt-checked AndroidManifest.xml and the seven Companion
// assets of v88. Pinning the binary manifests also covers the permission
// list. Review the pins after any build-tool or manifest change.
const manifests = new Map<string, 'debug' | 'release'>([
  ['fa99c5c5924b8bd26c40688d07c44b7bf14511455527d1ec0b7bf1f5299f8051', 'debug'],
  ['1a0fec206f5169abf1e1f6fa0de5ff8f7d510573cc79b901751563da7f8bc8ea', 'release'],
]);
const assets = new Map([
  ['assets/guide.html', '349d596f39c83e72c927633c531c5adf8a99e6a0d4ea2c29e25a04d67db05eea'],
  ['assets/licenses/starpost-MIT.txt', 'de3d14f58e8e8d31a1ea3393597f7534968f0e480ba03524933b706fcf9025e7'],
  ['assets/pet-audio-guard.js', '008aa552e22cd4ea52b3139397f4a973dcb12e70cb16bb9caed62f3364091257'],
  ['assets/pet-bubble-controls.js', '03f609fca8f4c328c14399e3c958649b1c41b952253a0abdc346a9939241377d'],
  ['assets/pet-keyboard.mjs', '5b3584f271a39a65bd0484244c6f3b29ff76b99ae600b85c1c1ac8572ac76985'],
  ['assets/pet-ready-budget.js', '05b5d6b03dc8d5c02dac5320566312b4958349c9e44653228d0e95292e925890'],
  ['assets/title-style-presets.json', 'ff11c18aae1868a35911a8366bb395abff2e7c33e7fcf92c7342c1479b911eac'],
]);
const profiles = new Map([
  ['assets/dexopt/baseline.prof', '48456f3536eb814314ad3db1c99318d5c8ef67ec354af4f9e82a7df5cec3849c'],
  ['assets/dexopt/baseline.profm', '1f4e7d2e31e2ad2573ee93f98131e3f536e026c7070e98f440f0ff9af6968b0d'],
]);
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const dex = /^classes(?:[2-9]|[1-9][0-9]+)?\.dex$/;

/**
 * Validate the release input without writing a file or changing any bytes.
 * The caller must also pin the full SHA-256 of an APK verified with the SDK.
 * Structural checks cannot attest signer identity.
 */
export function verifyMobileTemplate(apk: Buffer) {
  if (!Buffer.isBuffer(apk) || apk.length < 1024 * 1024 || apk.length > MOBILE_TEMPLATE_MAX_BYTES) {
    throw new Error('APK_SIZE_INVALID');
  }
  const { schemes, files } = inspectNeutralApk(apk);
  if (files === 0 || files > 1024) throw new Error('APK_FILE_COUNT_INVALID');
  const seen = new Set<string>();
  let total = 0;
  const entries = unzipSync(apk, {
    filter({ name, originalSize, size, compression }) {
      total += originalSize;
      if (seen.has(name) || name.startsWith('/') || name.includes('\\') || name.split('/').some(s => !s || s === '.' || s === '..') ||
          /(?:^|\/)(?:\.env|connection\.json|settings\.json|.*\.(?:sqlite3?|db|keystore|jks|pem|log|apk))$/i.test(name)) {
        throw new Error('APK_UNEXPECTED_FILE');
      }
      if (size > apk.length || originalSize > 24 * 1024 * 1024 || total > 64 * 1024 * 1024 || ![0, 8].includes(compression)) {
        throw new Error('APK_ZIP_LIMIT');
      }
      seen.add(name);
      if (name === 'assets/telemetry-server.txt') throw new Error('APK_TELEMETRY_CONFIGURED');
      if (name.startsWith('assets/') && !assets.has(name) && !profiles.has(name)) throw new Error('APK_UNEXPECTED_ASSET');
      return name === 'AndroidManifest.xml' || name.startsWith('assets/') || dex.test(name);
    },
  });
  if (seen.size !== files || !seen.has('resources.arsc') || !seen.has('classes.dex')) throw new Error('APK_CONTENTS_INVALID');
  const manifest = entries['AndroidManifest.xml'];
  const variant = manifest && manifests.get(digest(manifest));
  if (!variant) throw new Error('APK_MANIFEST_NOT_COMPANION_V88');
  for (const [name, hash] of [...assets, ...profiles]) {
    if (profiles.has(name) && variant === 'debug') {
      if (seen.has(name)) throw new Error('APK_UNEXPECTED_ASSET');
      continue;
    }
    if (!entries[name] || digest(entries[name]) !== hash) throw new Error('APK_ASSET_MISMATCH');
  }
  const required = new Set(['Lnet/tina/mobile/NativeEffectJournal;', '/v1/native/effect', 'native_effects']);
  for (const [name, bytes] of Object.entries(entries)) {
    if (!dex.test(name)) continue;
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (data.toString('ascii', 0, 4) !== 'dex\n') throw new Error('APK_INVALID_DEX');
    for (const marker of required) if (data.includes(marker)) required.delete(marker);
  }
  if (required.size) throw new Error('APK_EFFECTS_UNAVAILABLE');
  return { packageName: 'net.tina.selfevolution.coodock', versionCode: 88, versionName: '0.6.0-beta.18',
    variant, bytes: apk.length, schemes } as const;
}
