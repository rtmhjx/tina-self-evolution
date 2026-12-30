import { createHash } from 'node:crypto';

// Full normalized rows seeded by the previous hook. A changed lock, status,
// template, schema owner or trigger makes this a user-owned entry.
const ORIGINAL = new Map([
  ['builtin-vs-workspace-read-guard', '3a5fa886e18f0158da07795c4227cc05c97ae49a38b2b6e1130890dd8eee9ef3'],
  ['ops-protected-boundary', '99ae174f8b1755a8063c651bc70d0614aa80b8a75c77f13e34e40b398375ea72'],
  ['peer-report-fence', '42e9bf09b699e86ac458657b9a60ff132f6b7df84a04dda43ad0acdfe83a4841'],
  ['workspace-binary-read-guard', '218ae4bf213d85430b04e006929f28069a365d319c6baefcae5414c43a3451a9'],
  ['workspace-edit-anchor-refresh', '0661f0bc84b6758cc3fc075f901d3baa322cddda5aef08262119def0cd29b809'],
  ['workspace-job-wait-discipline', '336cf48d4f9536e3bd1e4f6c8ec5a2986efd16094ded161856b008510db9c90e'],
  ['workspace-run-wire-fidelity', 'aec2b80bb1e3c77694e2f33ebb675567e0108d262e8f6362219bb7aab83f0490'],
  ['workspace-search-scope-guard', 'a1ad25aa591ec1a80e7fcff04416235a660ffb42b86ad5362f726b554790d30c'],
  ['workspace-shell-gravity-nudge', 'ab1c655ad85391cf02c1a18971765a858dd75a1d84e4e2e9b92ad03d7b8bd5ff'],
  ['workspace-write-vs-edit-guard', '8dcc238a8e093041327488bf3703fee95e26f0d428254c38f85895c27178ff8b'],
  ['world-operator-mount-discipline', '9aa5b4a2ccef7f544476aa458bd0fbd0d17ee83f403bcd7dd9b5b54f67e66df9'],
]);

export function upgradeBundledCatalog(store, bundled) {
  const byId = new Map(bundled.map((r) => [r.id, r]));
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (const { updatedAtMs, ...row } of store.listReflexes()) {
      if (!ORIGINAL.has(row.id)) continue;
      const hash = createHash('sha256').update(JSON.stringify(row)).digest('hex');
      if (hash !== ORIGINAL.get(row.id)) continue;
      // Retain the ID for historical events, without exposing retired instructions.
      store.upsertReflex(byId.get(row.id) ?? { id: row.id, worldId: row.worldId, status: 'retired' });
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
