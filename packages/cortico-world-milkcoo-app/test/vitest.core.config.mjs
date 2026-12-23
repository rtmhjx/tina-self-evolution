import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const tests = 'packages/cortico-world-milkcoo-app/test';

export default defineConfig({
  root,
  cacheDir: join(tmpdir(), 'coodock-vite-' + process.pid),
  resolve: { alias: [{ find: /^cortico\//, replacement: fileURLToPath(new URL('../../../vendor/cortico/src/', import.meta.url)) }] },
  test: {
    include: [tests + '/real-core-fixture.test.ts'],
    setupFiles: [tests + '/fixtures/loopback-only.mjs'],
    env: { CORTICO_LANGUAGE: 'zh' },
    cache: false,
    pool: 'forks',
    testTimeout: 30_000,
  },
});
