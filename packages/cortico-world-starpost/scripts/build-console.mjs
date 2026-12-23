// SPDX-License-Identifier: AGPL-3.0-only
// Tina, 2026-12-24. Pin the signed metadata in the client, without fetching or executing panels.
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { readSigned, SNAPSHOT, KEY_FILE } from '../../../tina/verified/verify.mjs';

const [snapshot, key] = await Promise.all([readFile(SNAPSHOT), readFile(KEY_FILE)]);
readSigned(snapshot, key);
await build({
  entryPoints: ['src/console/client.ts'], outfile: 'dist/console.js',
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
  define: {
    __STARPOST_CATALOG__: JSON.stringify(JSON.parse(snapshot.toString('utf8'))),
    __STARPOST_SPKI__: JSON.stringify(key.toString('utf8').trim()),
  },
});
