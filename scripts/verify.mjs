#!/usr/bin/env node
/** Ordered, fail-fast verification. Build once. Keep test state out of the real deployment. */
import product from '../app/product.cjs';
import { check, tsc, vitest } from './checks.mjs';
check('Local packages and provenance', '.', ['scripts/doctor.mjs', '--require-electron']);
check('Component licenses and package notices', '.', ['scripts/check-licensing.mjs', '--pack']);
check('Stage Cortico, settings and built-ins', '.', ['--import', 'tsx', 'scripts/stage.ts'], { isolate: false });
for (const project of ['tsconfig.json', 'tsconfig.web.json', 'tsconfig.worlds.json']) {
  check('TypeScript · ' + project, '.', [tsc, '-p', project, '--noEmit']);
}
check('Desktop and Coo', '.', [vitest, 'run', '--maxWorkers=2']);
check('Desktop pet', '.', [vitest, 'run', '--config', 'vitest.worlds.config.ts', '--maxWorkers=2']);
check('Tina modules', '.', ['scripts/test-series.mjs']);
check('Cross-package contracts and Swarm', '.', [
  '--test', '--test-concurrency=1', 'scripts/cross-pkg-contract.test.mjs',
  'scripts/step45-bridge.test.mjs', 'scripts/integration/*.test.mjs',
]);
check('Search, mobile, community and FFAHub', '.', ['scripts/test-community.mjs']);
check('Desktop Core · loopback', '.', ['scripts/smoke.mjs']);
console.log(`\n${product.label} · verification completed`);
