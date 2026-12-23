#!/usr/bin/env node
import * as tina from './swarm/runtime.mjs';

if (process.platform !== 'win32') process.umask(0o077);
if (process.argv[2] === 'selftest' && process.argv.length === 3) {
  await import('./integration/swarm-core.test.mjs');
} else {
  const pkg = import.meta.resolve('cortico-swarm-cli/package.json');
  const { runCli } = await import(new URL('./bin/cortico-swarm.mjs', pkg));
  process.exitCode = await runCli(process.argv.slice(2), tina);
}
