// SPDX-License-Identifier: AGPL-3.0-only
// Only read the public, signed Starpost catalogue and its declarative JSON panels.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ORIGIN = 'https://8.137.59.209/downloads/ffa/addons/starpost/v2';
export const PUBLIC_KEY_URL = 'https://www.starpost.com.cn/addon-catalog.spki';
export const CATALOG_URL = ORIGIN + '/catalog.json';
export const SNAPSHOT = new URL('./starpost-stable.json', import.meta.url);
export const KEY_FILE = new URL('./starpost.spki.base64', import.meta.url);
const keyPin = '945122c2e7702a1f27f461144f161758699d1412bb74fe43a76fae4784d2d13f';
const cap = 262144;
const decoder = new TextDecoder('utf-8', { fatal: true });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function expect(ok, message) {
  if (!ok) throw new Error(message);
}

function decode(bytes, max) {
  expect(bytes.length > 0 && bytes.length <= max, '接收的数据为空或超出大小限制');
  return decoder.decode(bytes);
}

function decode64(text) {
  expect(typeof text === 'string' && text.length > 0, '缺少 Base64 字段');
  const data = Buffer.from(text, 'base64');
  expect(data.toString('base64') === text, 'Base64 字段格式错误');
  return data;
}

function publicKey(raw) {
  const spki = decode64(decode(raw, 1500).trim());
  expect(sha256(spki) === keyPin, '星邮签名公钥与固定指纹不符，请先核对官方公告');
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function validRelease(release) {
  return typeof release?.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(release.version) &&
    Number.isSafeInteger(release.size) && release.size > 0 && release.size <= 32768 &&
    typeof release.sha256 === 'string' && /^[0-9a-f]{64}$/.test(release.sha256);
}

export function checkService(service) {
  expect(typeof service?.id === 'string' && /^[a-z][a-z0-9-]{1,47}$/.test(service.id) &&
    service.id !== 'starpost-owner', '非法小程序标识');
  expect(validRelease(service) && Array.isArray(service.history) && service.history.every(validRelease), '小程序版本信息不完整');
  expect(Array.isArray(service.platforms) && service.platforms.length > 0 &&
    service.platforms.every(x => x === 'web' || x === 'android'), '未识别的小程序平台');
  expect(Array.isArray(service.permissions) && service.permissions.every(x => x === 'profile.basic'), '小程序声明了未识别的权限');
}

export function readSigned(raw, keyBytes) {
  const envelope = JSON.parse(decode(raw, cap));
  expect(envelope && typeof envelope.payload === 'string' &&
    Object.keys(envelope).sort().join(',') === 'payload,signature', '目录封装格式错误');
  const payload = Buffer.from(envelope.payload, 'utf8');
  expect(verify('RSA-SHA256', payload, publicKey(keyBytes), decode64(envelope.signature)), '星邮目录签名校验失败');
  const doc = JSON.parse(envelope.payload);
  expect(doc?.format === 2 && doc.channel === 'starpost-stable' &&
    Number.isSafeInteger(doc.serial) && doc.serial >= 1 &&
    Array.isArray(doc.services) && doc.services.length <= 128, '目录格式或发布通道不匹配');
  const ids = new Set();
  for (const service of doc.services) {
    checkService(service);
    expect(!ids.has(service.id), '目录含有重复的小程序标识');
    ids.add(service.id);
  }
  return { channel: doc.channel, serial: doc.serial, sha256: sha256(payload), services: doc.services };
}

export function isNewer(local, remote) {
  expect(remote.serial >= local.serial, '远程目录序号低于本地，已拒绝回退');
  expect(remote.serial !== local.serial || remote.sha256 === local.sha256, '相同序号的目录内容不同，已拒绝替换');
  return remote.serial > local.serial;
}

export function panelURL(service) {
  checkService(service);
  return ORIGIN + '/' + service.id + '/' + service.version + '/panel.json';
}

export function checkPanel(service, raw) {
  checkService(service);
  expect(raw.length === service.size && sha256(raw) === service.sha256, service.id + ' 的长度或摘要不匹配');
  const data = JSON.parse(decode(raw, 32768));
  expect(data?.format === 1 && data.id === service.id && data.version === service.version, service.id + ' 的面板标识不匹配');
}

async function download(url, max, get) {
  const response = await get(url, {
    method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  expect(response.ok && response.body, '无法读取星邮公开数据，HTTP ' + response.status);
  const chunks = [];
  let total = 0;
  for await (const bytes of response.body) {
    total += bytes.byteLength;
    expect(total <= max, '远程文件超出大小限制');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function replace(snapshot, keyBytes, remote, bytes) {
  const target = snapshot instanceof URL ? fileURLToPath(snapshot) : snapshot;
  const temp = target + '.' + randomUUID() + '.tmp';
  const lock = target + '.lock';
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    const current = readSigned(await readFile(target), keyBytes);
    if (!isNewer(current, remote)) return false;
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o644 });
    readSigned(await readFile(temp), keyBytes);
    await rename(temp, target);
    return true;
  } finally {
    await unlink(temp).catch(() => {});
    await unlink(lock);
  }
}

export async function verifyCatalog({ mode = 'offline', get = fetch, snapshot = SNAPSHOT } = {}) {
  expect(['offline', 'check-online', 'refresh'].includes(mode), '运行模式无效');
  const keyBytes = await readFile(KEY_FILE);
  const local = readSigned(await readFile(snapshot), keyBytes);
  let current = local;
  let updated = false;
  if (mode !== 'offline') {
    const [remoteKey, bytes] = await Promise.all([
      download(PUBLIC_KEY_URL, 1500, get), download(CATALOG_URL, cap, get),
    ]);
    const remote = readSigned(bytes, remoteKey);
    const newer = isNewer(local, remote);
    // Verify every current panel without loading UI code or invoking service actions.
    for (const service of remote.services) {
      checkPanel(service, await download(panelURL(service), service.size, get));
    }
    if (newer && mode === 'refresh') updated = await replace(snapshot, keyBytes, remote, bytes);
    current = remote;
  }
  return {
    mode, localSerial: local.serial, channel: current.channel, serial: current.serial,
    sha256: current.sha256, updated, signed: true, panelsChecked: mode !== 'offline',
    services: current.services.map(service => ({
      id: service.id, version: service.version, size: service.size, sha256: service.sha256,
      platforms: service.platforms, permissions: service.permissions, url: panelURL(service),
    })),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help')) {
    console.log('用法    node verify.mjs [--check-online | --refresh] [--json]\n默认离线验签。--check-online 只读核对线上目录与面板。--refresh 通过全部校验后更新签名快照。');
    return;
  }
  expect([...args].every(a => ['--check-online', '--refresh', '--json'].includes(a)), '不支持该参数，使用 --help 查看选项');
  expect(!(args.has('--check-online') && args.has('--refresh')), '请只选择一种联网模式');
  const mode = args.has('--refresh') ? 'refresh' : args.has('--check-online') ? 'check-online' : 'offline';
  const result = await verifyCatalog({ mode });
  if (args.has('--json')) return console.log(JSON.stringify(result, null, 2));
  console.log('星邮正式目录 #' + result.serial + ' 签名有效，共 ' + result.services.length + ' 项。');
  for (const s of result.services) console.log('  ' + s.id + '  ' + s.version + '  ' + s.size + ' B');
  if (!result.panelsChecked) console.log('已离线验证快照。加 --check-online 可核对线上面板和最新版本。');
  else {
    console.log('已核对线上签名、公钥指纹、面板标识、长度和 SHA-256 摘要。');
    if (result.updated) console.log('已更新快照。未安装小程序。');
    else if (result.serial > result.localSerial) console.log('发现新目录。可用 --refresh 更新本地快照。');
    else console.log('当前快照与线上版本一致。');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error('校验失败，' + error.message); process.exitCode = 1; });
}
