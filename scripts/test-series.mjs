import { check } from './checks.mjs';

check('Offline tool schema parity', '.', ['scripts/sync-tool-contracts.mjs', '--check']);
for (const name of [
  'cortico-world-self-evolution', 'cortico-world-peer-stream', 'cortico-world-hot-change',
  'cortico-self-evo', 'cortico-self-mem', 'cortico-swarm-cli',
]) {
  check(name, 'packages/' + name, ['--test', '--test-concurrency=1', 'test/**/*.test.mjs']);
}
check('Step 4/5 advisory', 'packages/cortico-world-step45-advisory', ['--test', 'tests/step45.test.mjs']);
check('Step 5 · paired replay', 'packages/cortico-world-step5-advisory', ['--test', 'tests/step5.test.mjs']);
check('Workspace · description', 'packages/cortico-world-self-evolution', ['scripts/describe.mjs', '--check']);
check('Hot Change · description', 'packages/cortico-world-hot-change', ['scripts/gen-describe.mjs', '--check']);
check('Self Evo · lint', 'packages/cortico-self-evo', ['bin/self-evo.mjs', 'lint']);
check('Self Mem · doctor', 'packages/cortico-self-mem', ['bin/self-mem.mjs', 'doctor', '--json']);
check('Swarm · presets', 'packages/cortico-swarm-cli', [
  '--input-type=module', '-e', "import { validateBuiltInPresets } from './src/schema.mjs'; validateBuiltInPresets()",
]);
