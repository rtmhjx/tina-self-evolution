import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist', 'keyboard-test');
mkdirSync(output, { recursive: true });
const run = (name, args) => execFileSync(name, args, { cwd: root, stdio: 'inherit' });
run('javac', ['-encoding', 'UTF-8', '-d', output,
  'android/src/net/tina/selfevolution/coolink/KeyboardInsetsTracker.java',
  'scripts/KeyboardInsetsTrackerTest.java']);
run('java', ['-ea', '-cp', output, 'net.tina.selfevolution.coolink.KeyboardInsetsTrackerTest']);
