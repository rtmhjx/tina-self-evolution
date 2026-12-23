import { expect, it } from 'vitest';
import { figurePacks } from '../src/packs.ts';

it('ships only the redistributable Coo pack, with no missing optional textures', () => {
  const { packs, problems } = figurePacks([]);
  expect(problems).toEqual([]);
  expect(packs.map((p) => p.id)).toEqual(['coo']);
});
