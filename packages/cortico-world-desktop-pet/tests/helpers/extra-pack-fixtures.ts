/** Load two texture-free manifest fixtures for upstream multi-pack behavior tests. */
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { BUILTIN_PACKS } from '../../src/packs.ts';

const fixtures = BUILTIN_PACKS as { dir: string; base: string }[];
const saved = fixtures.length;
for (const name of ['whale', 'kitten']) {
  fixtures.push({ dir: fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url)), base: `/web/${name}/` });
}
afterAll(() => { fixtures.splice(saved); });
