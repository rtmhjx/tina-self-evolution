/** Keep the standalone offline linter independent of a running Core. The
 * checked-in snapshot carries only schema constraints, never model guidance.
 * Run this after regenerating describe.json for one of the packages below. */
import { readFileSync, writeFileSync } from 'node:fs';

const packages = new URL('../packages/', import.meta.url);
const output = new URL('cortico-self-evo/src/tool-parameters.json', packages);
const sources = [
  'cortico-world-self-evolution',
  'cortico-world-peer-stream',
  'cortico-world-hot-change',
  'cortico-bot-coo',
];
const entries = new Map();
for (const pkg of sources) {
  const file = new URL(pkg + '/describe.json', packages);
  for (const { name, parameters } of JSON.parse(readFileSync(file, 'utf8')).tools) {
    if (!name || !parameters || entries.has(name)) throw new Error(`Invalid or repeated tool in ${pkg}: ${name}`);
    entries.set(name, parameters);
  }
}

// A field can itself be named "description". Retain it in the properties
// dictionary and strip annotations only at a schema node.
const constraints = entries => JSON.stringify(entries, function (key, value) {
  if (key === 'description' && typeof value === 'string') return;
  return value;
});
const lines = [...entries].map(([name, schema]) => '  ' + JSON.stringify(name) + ': ' + constraints(schema));
const snapshot = '{\n' + lines.join(',\n') + '\n}\n';
if (process.argv[2] === '--check') {
  if (readFileSync(output, 'utf8') !== snapshot) throw new Error('Run node scripts/sync-tool-contracts.mjs after changing tool parameters.');
} else {
  writeFileSync(output, snapshot);
}
console.log(`Checked ${entries.size} offline tool contracts against ${sources.length} descriptions.`);
