/** Boot the actual desktop Core in a throwaway deployment, with no provider credentials or display. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const combined = process.argv.includes('--combined-workspace');
const active = ['console', 'desktop-pet', 'free-search'];
const dormant = ['peer-stream', 'milkcoo-app', 'bloom', 'starpost', 'fast-cua'];
if (combined) active.push('workspace');
else dormant.push('workspace', 'hot-change');
const legacy = process.argv.includes('--legacy-advisories') ? ['step45', 'step5'] : [];
active.push(...legacy);
const workshop = process.argv.indexOf('--workshop');
if (workshop >= 0) {
  if (!process.argv[workshop + 1]) throw new Error('Provide the path to the original Workshop .tgz');
  dormant.push('avatar-workshop');
}
const all = [...active, ...dormant];
const temp = mkdtempSync(join(tmpdir(), 'tina-core-'));
const external = process.argv.indexOf('--app-dir');
const app = external >= 0 ? resolve(process.argv[external + 1]) :
  process.argv.includes('--packed') ? join(root, 'build/app') : root;
const packed = app !== root;
const deadline = (ms, txt) => delay(ms, undefined, { ref: false }).then(() => { throw new Error(txt); });
try {
  if (!existsSync(join(app, 'build/cortico/src/core'))) throw new Error('Run pnpm run build:cortico first.');
  const staged = JSON.parse(readFileSync(join(app, 'build/cortico/package.json'), 'utf8'));
  const { framework } = JSON.parse(readFileSync(join(root, 'tina/locks/base.json'), 'utf8'));
  assert.equal(staged.version, framework.version, 'Staged Core must enforce extension version requirements');
  const home = join(temp, 'home');
  const deployment = join(home, 'companion');
  mkdirSync(join(temp, 'extensions'), { recursive: true });
  const guard = createServer();
  guard.listen(0, '127.0.0.1');
  await once(guard, 'listening');
  const port = guard.address().port;
  guard.close();
  await once(guard, 'close');
  // The app's normal seed path must run for a new deployment.
  const load = path => import(pathToFileURL(join(app, path)).href);
  const fromApp = createRequire(join(app, 'package.json'));
  const unregister = fromApp('tsx/esm/api').register();
  await load('build/cortico/src/extensions/runtime.ts');
  const { seed } = await load('core/seed.ts');
  unregister();
  seed(home, 'zh');
  const configFile = join(deployment, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.web.port = port;
  for (const id of legacy) config.worlds[id] = { enabled: true };
  if (combined) config.worlds.workspace = { enabled: true, permissions: [], hotChange: { enabled: true } };
  if (workshop >= 0) {
    const installation = spawnSync(process.execPath, [
      join(root, 'scripts/fetch-release.mjs'), 'workshop', '--data', temp, '--archive', process.argv[workshop + 1],
      ...(external >= 0 ? ['--portable', resolve(app, '../..')] : []),
    ], { stdio: 'inherit', windowsHide: true });
    if (installation.status !== 0) throw installation.error || new Error('Could not install the isolated Workshop.');
  }
  writeFileSync(configFile, JSON.stringify(config));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|LANG|LC_ALL|TMP|TEMP|TMPDIR|SHELL)$/i.test(k)));
  const args = ['--import', 'tsx'];
  if (packed) {
    assert.ok(existsSync(join(app, 'build/core-modules.json')), 'Missing packaged module cache');
    args.push('--import', pathToFileURL(join(app, 'core/modules.mjs')).href);
  }
  const minGit = join(app, 'mingit/cmd');
  if (existsSync(minGit)) {
    const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
    env[key] = minGit + delimiter + env[key];
  }
  const child = spawn(process.execPath, [...args, 'core/boot.ts'], {
    cwd: app, stdio: ['ignore','pipe','pipe','ipc'], windowsHide: true,
    env: { ...env, HOME: temp, USERPROFILE: temp, APPDATA: join(temp, 'AppData/Roaming'), LOCALAPPDATA: join(temp, 'AppData/Local'),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      ...(packed && process.platform === 'win32' ? { pnpm_config_node_linker: 'hoisted' } : {}),
      CORTICO_HOME: home, CORTICO_EXTENSIONS_DIR: join(temp, 'extensions'),
      pnpm_config_store_dir: join(temp, 'pnpm/store'), pnpm_config_cache_dir: join(temp, 'pnpm/cache'),
      pnpm_config_state_dir: join(temp, 'pnpm/state'),
      CORTICO_DESKTOP_PET_HOST: JSON.stringify([process.execPath, '-e', 'process.exit(0)', '--']),
      TINA_TELEMETRY_ORIGIN: '', TINA_OTA_CONFIG: '', COOPANION_SELF_UPDATE: '0',
      COOPANION_SYSTEM_LANGUAGE: 'zh',
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    },
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { log = (log+b).slice(-3200); });
  const closed = once(child, 'close');
  try {
    const ready = await Promise.race([
      new Promise(done => child.on('message', msg => { if (msg.type === 'companion:ready') done(msg); })),
      closed.then(([code]) => { throw new Error('Core exited while starting (' + code + ')'); }),
      deadline(90000, 'Core bootstrap timed out'),
    ]);
    assert.equal(ready.keyMissing, true);
    assert.equal(ready.dataDir, join(deployment, 'data'));
    const origin = 'http://127.0.0.1:' + ready.port;
    const api = async (path, body) => {
      const reply = await fetch(origin + '/api/' + path, { signal: AbortSignal.timeout(15000),
        headers: { origin, 'content-type':'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      const data = await reply.json();
      assert.equal(reply.ok, true, path + ': ' + (data.error || reply.status));
      return data;
    };
    const worlds = async () => new Map((await api('worlds')).worlds.map(w => [w.id, w]));
    const initial = await worlds();
    const ext = await api('extensions');
    const settings = (await api('config')).groups;
    const tina = settings.find(g => g.group.id === 'tina');
    assert.ok(tina, 'Tina configuration group is missing');
    assert.equal(tina.values['selfMem.enabled'], true);
    assert.equal(tina.values['selfMem.allowSelfPatch'], false);
    assert.equal(tina.values['selfEvo.mode'], 'shadow');
    const companion = settings.find(g => g.group.id === 'companion');
    assert.ok(companion, 'Desktop configuration group is missing');
    assert.ok(!Object.keys(companion.values).some(key => /^companion\.(telemetry|autoUpdate|usage_|updates_)/.test(key)),
      'Consent switches must be absent without a configured destination');
    if (workshop >= 0) {
      assert.ok(ext.extensions.some(x => x.name === 'cortico-world-avatar-workshop' && x.state === 'loaded'), 'Workshop did not load');
    }
    if (process.argv.includes('--debug')) {
      console.log('Worlds', [...initial.values()].map(w => [w.id,w.enabled,w.status]));
      console.log('Extensions',ext.extensions.map(e => [e.name,e.state,e.enabled,e.worldId]));
    }
    assert.equal(initial.size, all.length);
    for (const id of all) {
      assert.ok(initial.has(id), 'Not loaded: ' + id);
      assert.equal(initial.get(id).status === 'active', active.includes(id), id);
    }
    assert.ok(ext.extensions.some(x => x.name === 'cortico-provider-coo' && x.state === 'loaded'), 'Coo provider was not installed');
    assert.equal(config.worlds['milkcoo-app']?.host, '127.0.0.1', 'First-run CooDock address');
    const pages = (await api('webui/manifest')).providers;
    for (const id of ['step45', 'step5']) {
      assert.equal(pages.some(p => p.id === 'world:' + id), legacy.includes(id), 'UI entry ' + id);
    }
    if (combined) {
      assert.ok(!pages.some(p => p.id === 'world:hot-change'));
      const workspace = pages.find(p => p.id === 'world:workspace');
      assert.deepEqual(workspace.panels.map(p => p.id), ['rules', 'runtime']);
      assert.ok(workspace.client?.js?.startsWith('/assets/'), 'Missing combined panel bundle');
      const asset = await fetch(origin + workspace.client.js, { signal: AbortSignal.timeout(15000), headers: { origin } });
      assert.equal(asset.ok, true);
      assert.ok((await asset.text()).length);
      const group = settings.find(g => g.group.id === 'world:workspace');
      assert.ok(Object.hasOwn(group.values, 'worlds.workspace.hotChange.defaultTtlMs'));
      await api('webui/providers/world%3Aworkspace/panels/runtime/status');
      await api('webui/providers/world%3Aworkspace/panels/rules/state');
    }
    for (const id of [combined ? 'workspace' : 'hot-change', 'fast-cua', ...legacy]) {
      for (const enabled of [!active.includes(id), active.includes(id)]) {
        await api('worlds/activation', {id, enabled});
        assert.equal((await worlds()).get(id).status === 'active', enabled, id);
      }
    }
    console.log('Core OK · ' + all.length + ' Worlds · active ' + active.join(', ') + ' · runtime toggle OK · no model key');
  } catch (error) {
    console.error(log.replaceAll(temp,'<temporary>'));
    throw error;
  } finally {
    if (child.connected) child.send({type:'companion:shutdown'});
    let ended = await Promise.race([closed, delay(10000, null, { ref: false })]);
    if (!ended) { child.kill(); await closed; throw new Error('Core did not stop gracefully'); }
    assert.equal(ended[0], 0, 'Core shutdown failed');
  }
} finally {
  // Windows Git object files may be read-only. The asynchronous remover handles those entries.
  await rm(temp, {recursive:true, force:true, maxRetries:5, retryDelay:200});
}
