/**
 * 打安卓包 dist/coolink.apk。只用安卓 SDK 自带的工具和 JDK,没有第三方依赖。
 *
 *   node scripts/build-android.mjs [--debug] [--ota=public|none] [--ota-base-url=https://...] [--version-code=N] [--version-name=S]
 *
 * SDK 在 ANDROID_HOME,没设就用默认位置;要有 build-tools 和 android-36 以上的平台。签名用本机的调试密钥
 * (dist/.android/debug.keystore);正式发布的密钥另定,见 README.md。
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), at = (...p) => join(root, ...p), out = at('dist/android'), win = process.platform === 'win32';
const args = process.argv.slice(2);
const debug = args.includes('--debug');
const argVal = (prefix) => { const hit = args.find((a) => a.startsWith(prefix + '=')); return hit ? hit.slice(prefix.length + 1).trim() : ''; };
const otaChannel = (argVal('--ota') || 'none').toLowerCase();
if (otaChannel !== 'public' && otaChannel !== 'none') throw new Error(`Invalid --ota value: ${otaChannel} (expected public|none)`);
const otaBaseUrl = otaChannel === 'public' ? argVal('--ota-base-url') : '';
if (otaBaseUrl && !/^https:\/\//i.test(otaBaseUrl)) throw new Error('--ota-base-url must start with https://');

const sdk = process.env.ANDROID_HOME ?? (win ? join(process.env.LOCALAPPDATA, 'Android/Sdk') : join(homedir(), process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk'));
const newest = (dir) => readdirSync(join(sdk, dir)).sort((a, b) => parseFloat(a.replace(/^\D+/, '')) - parseFloat(b.replace(/^\D+/, ''))).at(-1);
const tools = join(sdk, 'build-tools', newest('build-tools')), platform = join(sdk, 'platforms', newest('platforms'), 'android.jar');
const run = (cmd, cmdArgs, opts = {}) => execFileSync(cmd, cmdArgs, { stdio: ['ignore', 'inherit', 'inherit'], shell: cmd.endsWith('.bat'), ...opts });
const tool = (name) => join(tools, win ? `${name}${name === 'd8' || name === 'apksigner' ? '.bat' : '.exe'}` : name);
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

for (const need of ['pet/figures.json', 'gen/link.js']) if (!existsSync(at(need))) throw new Error(`没有 ${need},先跑 scripts/sync-pet.mjs 和 scripts/sync-link.mjs`);
const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'));
const version = argVal('--version-name') || process.env.COOLINK_VERSION_NAME || pkg.version;
const overrideCode = argVal('--version-code') || process.env.COOLINK_VERSION_CODE || (version === pkg.version ? String(pkg.androidVersionCode) : '');
let code;
if (overrideCode) {
  if (!/^[1-9]\d*$/.test(overrideCode)) throw new Error(`Invalid --version-code: ${overrideCode}`);
  code = Number(overrideCode);
} else {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(version);
  if (!m) throw new Error(`Cannot derive versionCode from versionName=${version}; pass --version-code`);
  const [, major, minor, patch, beta] = m.map(Number);
  code = ((major * 100 + minor) * 100 + patch) * 100 + (Number.isNaN(beta) ? 99 : beta);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'classes'), { recursive: true });
/* 页面 */
const assets = join(out, 'assets');
cpSync(at('app'), join(assets, 'app'), { recursive: true, filter: (f) => !f.endsWith('mock.js') });
for (const f of ['link.js', 'qr.js']) cpSync(at('gen', f), join(assets, 'gen', f));
cpSync(at('pet'), join(assets, 'pet'), { recursive: true });
cpSync(at('licenses'), join(assets, 'licenses'), { recursive: true });
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']) {
  cpSync(at(file), join(assets, 'licenses', file));
}
for (const [dir, name] of [['vendor/coopanion', 'coopanion'], ['vendor/coopanion/vendor/cortico', 'cortico']]) {
  cpSync(at(dir, 'LICENSE'), join(assets, 'licenses', name + '-LICENSE'));
}
cpSync(at('vendor/coopanion/packages/cortico-world-coopanion/THIRD_PARTY_NOTICES.md'), join(assets, 'licenses', 'coopanion-THIRD_PARTY_NOTICES.md'));
writeFileSync(join(assets, 'ota-config.json'), JSON.stringify({ channel: otaChannel, baseUrl: otaBaseUrl, versionCode: code, versionName: version }, null, 2) + '\n');

/* 清单：--ota=none 时剥离安装未知来源权限与 OtaFileProvider */
let manifestPath = at('android/AndroidManifest.xml');
if (otaChannel === 'none') {
  manifestPath = join(out, 'AndroidManifest.xml');
  let xml = readFileSync(at('android/AndroidManifest.xml'), 'utf8');
  xml = xml.replace(/^.*REQUEST_INSTALL_PACKAGES.*\r?\n/gm, '');
  xml = xml.replace(/\s*<provider android:name="\.OtaFileProvider"[\s\S]*?<\/provider>/g, '');
  writeFileSync(manifestPath, xml);
}

/* 外壳 */
run(tool('aapt2'), ['compile', '--dir', at('android/res'), '-o', join(out, 'res.zip')]);
run(tool('aapt2'), ['link', '-o', join(out, 'a.apk'), '-I', platform, '--manifest', manifestPath, '--java', join(out, 'gen'), '--version-code', String(code), '--version-name', version, ...(debug ? ['--debug-mode'] : []), join(out, 'res.zip')]);
run('javac', ['-encoding', 'UTF-8', '-source', '17', '-target', '17', '-Xlint:-options', '-cp', platform, '-d', join(out, 'classes'), ...walk(at('android/src')), ...walk(join(out, 'gen'))]);
run('jar', ['cf', join(out, 'classes.jar'), '-C', join(out, 'classes'), '.']);
run(tool('d8'), ['--release', '--min-api', '30', '--lib', platform, '--output', out, join(out, 'classes.jar')]);
// aapt2 在 Windows 上把资源目录写成反斜杠,安卓读不到,所以由 jar 加进去
run('jar', ['uf', join(out, 'a.apk'), 'classes.dex', 'assets'], { cwd: out });
run(tool('zipalign'), ['-f', '-p', '4', join(out, 'a.apk'), join(out, 'b.apk')]);
const keys = at('dist/.android/debug.keystore');
if (!existsSync(keys)) { mkdirSync(dirname(keys), { recursive: true }); run('keytool', ['-genkeypair', '-keystore', keys, '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US']); }
run(tool('apksigner'), ['sign', '--ks', keys, '--ks-pass', 'pass:android', '--out', at('dist/coolink.apk'), join(out, 'b.apk')]);
console.log(`${relative(process.cwd(), at('dist/coolink.apk'))} ${version} (${code}) ota=${otaChannel} ${(statSync(at('dist/coolink.apk')).size / 1e6).toFixed(1)} MB`);