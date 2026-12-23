/** Use Node directly so the same arguments are passed on Windows, Linux and macOS. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const vitest = join(root, 'node_modules/vitest/vitest.mjs');
export const tsc = join(root, 'node_modules/typescript/bin/tsc');
export const runtime = new URL('../vendor/cortico/src/extensions/runtime.ts', import.meta.url).href;
export const test = ['--test', '--test-concurrency=2'];
export function check(label, dir, args, { isolate = true } = {}) {
  const cwd = resolve(root, dir);
  const temp = isolate ? mkdtempSync(join(tmpdir(), 'tse-')) : '';
  console.log('\n── ' + label);
  try {
    let env = process.env;
    if (isolate) {
      const keep = /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|SHELL|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\))$/i;
      const config = join(temp, '.gitconfig');
      writeFileSync(config, '[init]\n\tdefaultBranch = main\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n');
      mkdirSync(join(temp, 'home'));
      const home = join(temp, 'home');
      env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key))),
        HOME: home, USERPROFILE: home, TMP: temp, TEMP: temp, TMPDIR: temp, XDG_CONFIG_HOME: join(home, '.config'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
        GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        CI: 'true', NO_COLOR: '1', CORTICO_LANGUAGE: 'zh', TZ: 'UTC',
        npm_config_cache: join(temp, 'npm'), npm_config_offline: 'true', npm_config_update_notifier: 'false',
        npm_config_audit: 'false', npm_config_fund: 'false',
      };
    }
    const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(label + ' failed (' + (result.signal ?? result.status) + ')');
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
}
