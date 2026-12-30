/** Ephemeral publisher for local installer fixtures. No private key is written to disk. */
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { slug } = require('../../app/product.cjs');
const { loadPolicy, prepare } = require('../../app/update-feed.cjs');

export function publisher(root, origin, { platform = 'linux', arch = 'x64', version = '1.1.0' } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const program = join(root, 'program');
  const trust = join(root, 'policy.json');
  mkdirSync(program, { recursive: true });
  const config = { origin, publicKey: publicKey.export({ format: 'pem', type: 'spki' }) };
  writeFileSync(trust, JSON.stringify(config));
  const policy = loadPolicy(trust, program);
  const name = platform === 'win32' ? `${slug}-Setup-${version}${arch === 'x64' ? '' : '-arm64'}.exe`
    : `${slug}-${version}-linux-x64.AppImage`;
  const file = join(root, name);
  writeFileSync(file, version);
  const release = prepare({ origin, platform, arch }, version, file, Date.now() + 86_400_000);
  const seal = (body) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') };
  };
  return { program, trust, config, policy, file, release, seal };
}

/** Emulates the two decisions that Electron's dedicated update session enforces on each request. */
export function requestFilter() {
  let before, headers;
  const test = (handle, input) => {
    let blocked;
    handle(input, ({ cancel }) => { blocked = cancel; });
    return blocked;
  };
  return {
    onBeforeRequest(fn) { before = fn; },
    onHeadersReceived(fn) { headers = fn; },
    blocks(url, method = 'GET') { return test(before, { url, method }); },
    rejects(url, responseHeaders, statusCode = 200) { return test(headers, { url, responseHeaders, statusCode }); },
  };
}
