import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import installerEvents from '../app/installer-events.cjs';
import writePayload from '../scripts/windows-installer-manifest.cjs';

const { takeInstallerFailure } = installerEvents;
let root;
let program;
let marker;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'coo-install-failure-'));
  program = join(root, '安装目录');
  marker = join(program, 'data', 'logs', 'last-update-error.txt');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('owns and hashes both Swarm entry points in an NSIS installation', () => {
  const targets = [{ name: 'nsis' }];
  const build = () => writePayload({ appOutDir: program, electronPlatformName: 'win32', targets });
  const launcher = readFileSync(join(process.cwd(), 'installer', 'tina-swarm.cmd'));
  for (const name of [
    'Tina Self Evolution.exe', 'resources/app-update.yml', 'resources/app/core/boot.ts',
    'resources/app/scripts/swarm.mjs', 'resources/app/node_modules/tsx/dist/loader.mjs',
  ]) {
    const path = join(program, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);
  }
  expect(build).toThrow('Missing installer payload entry: tina-swarm.cmd');
  writeFileSync(join(program, 'tina-swarm.cmd'), launcher);
  const marker = join(program, 'version');
  writeFileSync(marker, 'unrelated');
  expect(build).toThrow('Unmanaged installer payload entry: version');
  expect(readFileSync(marker, 'utf8')).toBe('unrelated');
  const { devDependencies } = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  writeFileSync(marker, devDependencies.electron);
  build();
  const manifest = readFileSync(join(program, 'coopanion-payload.sha256'), 'utf16le');
  expect(manifest).toContain(createHash('sha256').update(launcher).digest('hex') + ' tina-swarm.cmd\r\n');
  expect(manifest).toContain(' resources\\app\\scripts\\swarm.mjs\r\n');
});

/** The record as update.nsh writes it: UTF-16 LE with a BOM, CRLF lines. */
function record(owner, version) {
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, Buffer.from('﻿' + [owner, version, ''].join('\r\n'), 'utf16le'));
}

it('reports a quiet update failure once, for its program directory in any letter case', () => {
  record(program.toUpperCase(), '1.2.3');

  expect(takeInstallerFailure(program)).toEqual({ version: '1.2.3', logFile: join(dirname(marker), 'installer.log') });
  expect(takeInstallerFailure(program)).toBeNull();
});

it('does not report a record written for another program directory', () => {
  record(join(root, 'other copy'), '2.3.4');

  expect(takeInstallerFailure(program)).toBeNull();
});
