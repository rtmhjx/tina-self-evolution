/** Prepare the exact bytes for offline signing or seal them after verifying the signature and artifact. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import feed from '../app/update-feed.cjs';
import { checkBuild } from './release-artifact.mjs';

const { authenticate, loadPolicy, manifestName, prepare, verifyArtifact } = feed;
const [action, ...args] = process.argv.slice(2);

function run() {
  if (action === 'prepare' && args.length === 6) {
    const [origin, platform, arch, version, expires, file] = args;
    const release = prepare({ origin, platform, arch }, version, file, Date.parse(expires));
    checkBuild(file, release);
    process.stdout.write(JSON.stringify(release) + '\n');
    return;
  }
  if (action === 'seal' && args.length === 4) {
    const [config, payloadFile, signatureFile, artifact] = args;
    const policy = loadPolicy(resolve(config), resolve(import.meta.dirname, '..'));
    if (!policy) throw new Error('OTA_POLICY');
    const payload = readFileSync(payloadFile, 'utf8');
    const signature = readFileSync(signatureFile).toString('base64');
    const { platform, arch } = JSON.parse(payload);
    const release = authenticate({ payload, signature }, policy, platform, arch);
    checkBuild(artifact, release);
    verifyArtifact(artifact, release);
    process.stderr.write(`Verified ${manifestName(platform, arch)} and ${release.file}\n`);
    process.stdout.write(JSON.stringify({ payload, signature }) + '\n');
    return;
  }
  throw new Error('Usage\n  prepare ORIGIN PLATFORM ARCH VERSION EXPIRES_ISO FILE\n  seal POLICY PAYLOAD BINARY_SIGNATURE FILE');
}

try { run(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
