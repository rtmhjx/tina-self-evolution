// Run the Android-independent CooDock checks on JDK 17. Network access is opt-in.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { fetch: { type: 'boolean' }, cache: { type: 'string' }, world: { type: 'string' } } });
const project = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = resolve(values.cache ?? join(project, '.gradle', 'tina-tests'));
const artifacts = [
  ['junit/junit/4.13.2/junit-4.13.2.jar', '8e495b634469d64fb8acfa3495a065cbacc8a0fff55ce1e31007be4c16dc57d3'],
  ['org/hamcrest/hamcrest-core/1.3/hamcrest-core-1.3.jar', '66fdef91e9739348df7a096aa384a5685f4e875584cce89386a7a47251c4d8e9'],
  ['org/json/json/20240303/json-20240303.jar', '3cf6cd6892e32e2b4c1c39e0f52f5248a2f5b37646fdfbb79a66b46b618414ed'],
];

const jars = [];
for (const [path, digest] of artifacts) {
  const file = join(cache, basename(path));
  const present = existsSync(file);
  if (!present && !values.fetch) throw new Error(`Missing ${file}. Run once with --fetch to populate the test cache.`);
  let bytes;
  if (present) bytes = readFileSync(file);
  else {
    const response = await fetch(`https://repo.maven.apache.org/maven2/${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${path}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error(`Failed SHA-256 check for ${file}`);
  if (!present) {
    mkdirSync(cache, { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
  }
  jars.push(file);
}

function executable(name) {
  const bin = process.platform === 'win32' ? name + '.exe' : name;
  return process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', bin) : bin;
}

function run(name, args) {
  const exe = executable(name);
  const { status, error } = spawnSync(exe, args, { cwd: project, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`${name} failed with status ${status}`);
}

const classes = mkdtempSync(join(tmpdir(), 'coodock-jvm-'));
const policies = ['NativeEffectJournal', 'MicAndNotifyPolicy', 'SyncPollSchedule', 'VoiceAlertPolicy', 'VoiceStreamClient'];
const checks = ['NativeEffectJournalCheck', 'MicAndNotifyPolicyCheck', 'SyncPollScheduleUnitTest', 'VoiceAlertPolicyCheck', 'VoiceMediaQueuePolicyCheck', 'VoiceStreamClientCheck'];
const files = (tree, names) => names.map(name => `app/src/${tree}/java/net/tina/mobile/${name}.java`);
try {
  run('javac', ['--release', '17', '-encoding', 'UTF-8', '-proc:none', '-cp', jars.join(delimiter),
    '-d', classes, ...files('main', policies), ...files('test', [...checks, 'NativeEffectJournalWire'])]);
  run('java', ['-cp', [classes, ...jars].join(delimiter), 'org.junit.runner.JUnitCore',
    ...checks.map(name => 'net.tina.mobile.' + name)]);
  if (values.world) {
    const { checkNativeWire } = await import('./check-native-wire.mjs');
    await checkNativeWire(resolve(values.world), executable('java'), [classes, ...jars].join(delimiter));
  }
} finally {
  rmSync(classes, { recursive: true, force: true });
}
