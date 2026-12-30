import { check, runtime, test, tsc, vitest } from './checks.mjs';

check('Free Search · types', 'packages/cortico-world-free-search', [tsc, '-p', 'tsconfig.json']);
check('Free Search · fixtures', 'packages/cortico-world-free-search', [vitest, 'run', '--maxWorkers=2']);
check('Starpost · types', 'packages/cortico-world-starpost', [tsc, '-p', 'tsconfig.json']);
check('Starpost · client and server', 'packages/cortico-world-starpost', [
  '--import', 'tsx', '--import', runtime, ...test, 'tests/*.test.mjs', 'tests/*.test.ts',
]);
check('Fast CUA · local drivers and fixtures', 'packages/cortico-world-fast-cua', [...test, 'test/*.test.mjs']);
check('CooDock · shared identity adapter', 'packages/auth-adapter', [...test, 'test/*.test.mjs']);
check('CooDock · protocol fixtures', 'packages/cortico-world-milkcoo-app', [
  '--import', './test/fixtures/loopback-only.mjs', ...test, 'test/*.test.mjs',
]);
check('CooDock · vendored Core', '.', [vitest, 'run', '--config', 'packages/cortico-world-milkcoo-app/test/vitest.core.config.mjs', '--configLoader', 'runner']);
check('CooLink · source lock', 'mobile/coolink-ffa', ['scripts/check-source.mjs']);
check('CooLink · Coo loopback', '.', ['--import', 'tsx', ...test, 'scripts/coolink-loopback.test.mjs']);
check('FFAHub · signed catalog', '.', [...test, 'tina/verified/verify.test.mjs']);
check('CooDock · mobile source contract', '.', ['mobile/android/scripts/check-contract.mjs']);
