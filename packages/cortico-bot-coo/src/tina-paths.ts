import { join } from 'node:path';

/** A deployment owns its stores. No fallback to a user's global SelfMem directory. */
export function memoryOptions(dataDir: string, allowSelfPatch: boolean) {
  return {
    dataDir: join(dataDir, 'self-mem'),
    agentId: 'coo',
    canvasFilename: 'SELF.md',
    toolSurface: 'v2',
    ledgerMode: 'wal',
    captureReasoning: false,
    sharedSourcesDb: false,
    allowSelfPatch,
  } as const;
}

export const reflexDb = (dataDir: string) => join(dataDir, 'self-evo', 'reflex.sqlite');

export const reviewDb = (dataDir: string) => join(dataDir, 'self-evo', 'review.sqlite');

// SelfMem passes the Git environment on to each subprocess. A Git hook can inherit another index.
export function hasExternalGitTarget(): boolean {
  return Object.keys(process.env).some((key) =>
    /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i.test(key));
}
