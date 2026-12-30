import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { writeCoreModules } from '../scripts/core-modules.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** An app directory with the Core's entries, small, one importing a package and one failing on a known line. */
async function app(overrides: Record<string, string> = {}): Promise<string> {
  // Node resolves a file's links; the test removes the entry from disk, so the path it starts has to be the real one (macOS links /var)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'coo-modules-')));
  const files: Record<string, string> = {
    'package.json': '{"type":"module"}',
    'core/boot.ts': `const { main } = await import('./companion.ts');\nawait main();\n`,
    'core/system-proxy.ts': 'export {};\n',
    'core/companion.ts': [
      `import { shared } from 'cortico/shared.ts';`,
      `import { named } from 'pack';`,
      `interface Unused { a: string }`,
      `export async function main(): Promise<void> {`,
      `  const extension = await import(process.env.EXTENSION!) as { shared: object };`,
      `  let stack = '';`,
      `  try { fail(); } catch (err) { stack = (err as Error).stack!; }`,
      `  console.log(JSON.stringify({ url: import.meta.url, named, same: extension.shared === shared, stack }));`,
      `}`,
      `function fail(): never { throw new Error('known line'); }`,
    ].join('\n'),
    'build/cortico/src/shared.ts': 'export const shared: object = {};\n',
    'build/cortico/src/extensions/runtime.ts': 'export {};\n',
    'build/cortico/bots/cormini/index.ts': 'export {};\n',
    'build/cortico/bots/cormini/persona/persona.ts': 'export {};\n',
    'build/cortico/bots/cormini/persona/config.ts': 'export {};\n',
    'node_modules/pack/package.json': '{"name":"pack","type":"module","main":"index.js"}',
    'node_modules/pack/index.js': `export const named = 'from the package';\n`,
    'extension.ts': `export { shared } from './build/cortico/src/shared.ts';\n`,
    ...overrides,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  // the `cortico/` paths as Cortico's resolver maps them
  writeFileSync(join(dir, 'resolver.mjs'), `import { registerHooks } from 'node:module';
registerHooks({ resolve: (s, c, next) => next(s.startsWith('cortico/') ? new URL('build/cortico/src/' + s.slice(8), import.meta.url).href : s, c) });\n`);
  cpSync(join(ROOT, 'core', 'modules.mjs'), join(dir, 'core', 'modules.mjs'));
  await writeCoreModules(dir);
  return dir;
}

it('runs the Core from the one file, with its modules’ own URLs, source lines and instances', async () => {
  const dir = await app();
  // only the compiled file can serve these now
  for (const gone of ['core/boot.ts', 'core/companion.ts', 'build/cortico/src/shared.ts', 'node_modules/pack']) rmSync(join(dir, gone), { recursive: true });
  const url = (name: string) => pathToFileURL(join(dir, name)).href;
  const tsx = pathToFileURL(join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const run = spawnSync(process.execPath, ['--import', tsx, '--import', url('core/modules.mjs'), '--import', url('resolver.mjs'), join(dir, 'core', 'boot.ts')], {
    encoding: 'utf8', env: { ...process.env, EXTENSION: url('extension.ts') },
  });
  expect(run.stderr).toBe('');
  const said = JSON.parse(run.stdout) as { url: string; named: string; same: boolean; stack: string };
  expect(said).toMatchObject({ url: url('core/companion.ts'), named: 'from the package', same: true });
  expect(said.stack).toMatch(/companion\.ts:10:/);
});

it('keeps JSON data out of the JavaScript cache and honors import attributes', async () => {
  const dir = await app({
    'core/tools.json': '{"revision":1}',
    'core/boot.ts': [
      'import tools from "./tools.json" with { type: "json" };',
      'const version: number = tools.revision;',
      'console.log(version);',
    ].join('\n'),
  });
  try {
    const loader = join(dir, 'core/modules.mjs');
    const config = join(dir, 'core/tools.json');
    const index = JSON.parse(readFileSync(join(dir, 'build/core-modules.json'), 'utf8'));
    expect(index.sources['core/boot.ts']).toBeTruthy();
    expect(index.sources).not.toHaveProperty(['core/tools.json']);
    // This detects a cache that transpiles the data into a stale JS object too.
    writeFileSync(config, '{"revision":2}');
    const result = execFileSync(process.execPath, ['--import', pathToFileURL(loader).href, 'core/boot.ts'], {
      cwd: dir, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.trim()).toBe('2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
