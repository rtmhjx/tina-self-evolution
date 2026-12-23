import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { initSwarm, runDoctor } from '../src/index.mjs';
import { findNodeModulesPackageDir } from '../src/platform.mjs';
import { createCleanup, findFreeBasePort } from './_helpers.mjs';

test('findNodeModulesPackageDir locates companion packages even when ./package.json is omitted from exports', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-pkg-fallback-');
  const nm = join(root, 'node_modules');
  const nestedCwd = join(root, 'workspace', 'sub');
  mkdirSync(nestedCwd, { recursive: true });

  for (const name of [
    'cortico-world-self-evolution',
    'cortico-world-peer-stream',
    'cortico-self-evo',
    'cortico-self-mem',
  ]) {
    const pkgDir = join(nm, name);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version: '0.0.0', exports: { '.': './index.mjs' } }),
      'utf8',
    );
    writeFileSync(join(pkgDir, 'index.mjs'), 'export default {};\n', 'utf8');
  }

  const found = findNodeModulesPackageDir('cortico-world-peer-stream', [nestedCwd]);
  assert.equal(realpathSync(found), realpathSync(join(nm, 'cortico-world-peer-stream')));
  assert.equal(findNodeModulesPackageDir('nonexistent-pkg', [nestedCwd]), null);

  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });
  t.mock.method(process, 'cwd', () => nestedCwd);
  const diag = await runDoctor({ dir: swarmDir, cwd: nestedCwd, explicitDir: true });
  assert.equal(diag.ok, true);
  for (const name of [
    'cortico-world-self-evolution',
    'cortico-world-peer-stream',
    'cortico-self-evo',
    'cortico-self-mem',
  ]) {
    const entry = diag.optionalPackages.find((p) => p.name === name);
    assert.equal(entry?.found, true, `expected ${name} to be detected via node_modules fallback`);
  }
});
