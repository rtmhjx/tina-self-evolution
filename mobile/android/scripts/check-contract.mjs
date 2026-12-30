// Offline cross-project checks. No Android SDK, running World, credentials or network required.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { world: { type: 'string' }, ios: { type: 'string' } } });
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const main = join(root, 'app/src/main');
const java = join(main, 'java/net/tina/mobile');
const backend = resolve(values.world ?? join(root, '../../packages/cortico-world-milkcoo-app'));
const ios = resolve(values.ios ?? join(root, '../ios'));
const text = path => readFileSync(path, 'utf8');
const world = text(join(backend, 'src/world.mjs'));
const store = text(join(backend, 'src/store.mjs'));
const android = text(join(java, 'SyncClient.java'));
const swift = text(join(ios, '奶Coo/CooStore.swift'));
const v = text(join(java, 'VoiceStreamClient.java'));
const manifest = text(join(main, 'AndroidManifest.xml'));
const app = text(join(root, 'app/build.gradle'));
const pkg = JSON.parse(text(join(backend, 'package.json')));
assert.equal(pkg.name, 'cortico-world-milkcoo-app');
assert.equal(pkg.cortico.kind, 'world');
assert.equal(pkg.cortico.api, 6);
assert.match(app, /versionCode\s+88\b/);
assert.match(app, /versionName\s+'0\.6\.0-beta\.18'/);
assert.match(app, /'PRIVATE_SELF_UPDATE', 'false'/);
assert.match(app, /'LOCAL_WORKBENCH', 'false'/);
assert.doesNotMatch(manifest, /ACCESS_(?:FINE|COARSE|BACKGROUND)_LOCATION|REQUEST_INSTALL_PACKAGES/);
assert.equal(existsSync(join(main, 'assets/telemetry-server.txt')), false);
assert.match(text(join(java, 'AppSelfUpdateGate.java')), /enabled\(\)\s*\{\s*return false;/);
assert.match(text(join(ios, 'MilkCoo.xcodeproj/project.pbxproj')), /MARKETING_VERSION = 0\.2\.2;/);

for (const body of [world, android, swift]) assert.ok(body.includes('tina-mobile/1'));
const routes = ['health', 'messages', 'media', 'feed', 'coo-events', 'pet/touch'];
for (const route of routes) {
  for (const [name, content] of Object.entries({ world, android, ios: swift })) {
    assert.ok(content.includes('/v1/' + route), name + ' missing ' + route);
  }
}
for (const route of ['worlds', 'source']) {
  assert.ok(android.includes('/v1/' + route) && world.includes('/v1/' + route), route);
}
for (const route of ['ios/pair', 'camera/session', 'camera/frame', 'camera/control']) {
  assert.ok(swift.includes('/v1/' + route) && world.includes('/v1/' + route), route);
}
for (const field of ['id', 'device_id', 'text', 'created_at']) {
  assert.ok(android.includes('.put("' + field + '"') && world.includes('body.' + field), field);
}
for (const field of ['server_id', 'items', 'next_cursor', 'has_more']) {
  assert.ok(android.includes('("' + field + '")') && store.includes(field), field);
}
// Both feeds can complete at cursor zero. A previous server's row may have the same cursor.
const local = text(join(java, 'LocalStore.java'));
for (const [method, table] of [['applyFeed', 'sync'], ['applyCooEvents', 'coo_event_sync']]) {
  const start = local.indexOf(`boolean ${method}(`);
  const guard = local.indexOf(`atCompletedCursor(db, "${table}"`, start);
  assert.ok(start >= 0 && guard > start && guard < local.indexOf('db.beginTransaction()', start), method);
  assert.match(local.slice(start, guard), /baselineComplete && items\.length\(\) == 0/);
}
const checkpoint = local.slice(local.indexOf('boolean atCompletedCursor('), local.indexOf('boolean applyCooEvents(')).replace(/\s+/g, ' ');
assert.match(checkpoint, /"endpoint=\?".*"rowid DESC", "1"/);
assert.match(checkpoint, /serverId\.equals\(.*\) && .* == next && .* != 0/);

// Run the app's actual queue probe against a populated database, including a second writable open.
const db = new DatabaseSync(':memory:');
try {
  const ddl = [...local.matchAll(/db\.execSQL\("(CREATE .*?)"\);/g)].map(m => m[1]);
  db.exec(ddl.find(sql => sql.startsWith('CREATE TABLE pet_touches(')));
  db.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000) " +
    "INSERT INTO pet_touches SELECT i,'home','poke','2026-01-01','accepted' FROM n");
  const index = ddl.find(sql => sql.includes(' ON pet_touches(') && sql.includes("WHERE state='queued'"));
  db.exec(index);
  db.exec(index);
  const probe = local.match(/"(SELECT 1 FROM pet_touches WHERE [^"]+)"/)[1];
  const pending = db.prepare(probe);
  assert.ok(db.prepare('EXPLAIN QUERY PLAN ' + probe).all('home').some(row => row.detail.includes('SEARCH pet_touches')));
  db.exec("INSERT INTO pet_touches VALUES('new','home','pet','2026-01-02','queued')");
  assert.ok(pending.get('home'));
  assert.equal(pending.get('other'), undefined);
  db.exec("UPDATE pet_touches SET state='accepted' WHERE id='new'");
  assert.equal(pending.get('home'), undefined);
} finally { db.close(); }

const template = text(join(backend, 'src/apk-bootstrap.mjs'));
const reader = text(join(java, 'ApkBootstrap.java'));
const marker = /\bID\s*=\s*(0x[0-9a-f]+)/i;
assert.ok(marker.test(template));
assert.equal(template.match(marker)?.[1], reader.match(marker)?.[1]);
assert.match(v, /health\.optBoolean\("media_stream", false\)/);
assert.match(v, /if \(!serverMediaStream\)\s*\{\s*return new StreamDecision\(Route\.MEDIA_FETCH/);
assert.match(android, /VoiceStreamClient\.supportsMediaStream\(health\)/);
assert.match(android, /fetchLegacyMedia\(/);
// The native channel is negotiated only for the Android direct connection.
// Keep the optional capability separate from the common iOS/Android protocol.
const bridge = text(join(java, 'NativeBridgeOwner.java'));
const surface = text(join(java, 'NativeSurfaceServer.java'));
const runtime = text(join(java, 'MobileRuntime.java'));
const service = text(join(java, 'MobileService.java'));
const handbook = text(join(main, 'assets/guide.html'));
// A paired Companion uses the in-process bridge. Only a local Workbench
// engine needs a listening socket. Keep the old authenticated route intact.
assert.match(surface, /if \(BuildConfig\.LOCAL_WORKBENCH\) \{\s*server = new ServerSocket/);
assert.ok(surface.includes('MessageDigest.isEqual'));
assert.doesNotMatch(runtime, /registerAudioDeviceCallback|void onAvailable\(/);
assert.doesNotMatch(service, /ACTION_REFRESH_VOICE_MUTE_UI/);
assert.doesNotMatch(handbook, /data:image|<script\b|(?:src|href)="(?!#)/i);
for (const [, anchor] of text(join(java, 'MainActivity.java')).matchAll(/handbookAnchor = "([^"]+)"/g)) {
  assert.ok(handbook.includes(`id="${anchor}"`), anchor);
}
assert.ok(handbook.includes('id="credits"') && handbook.includes('<details'));
const journal = text(join(java, 'NativeEffectJournal.java'));
const channel = text(join(backend, 'src/native-device.mjs'));
for (const route of ['poll', 'result', 'effect']) {
  for (const source of [bridge, world]) assert.ok(source.includes('/v1/native/' + route), route);
}
for (const field of ['native_effects', 'server_id']) {
  assert.ok(bridge.includes(field) && channel.includes(field), field);
}
for (const state of ['succeeded', 'playback_error', 'stopped']) {
  assert.ok(surface.includes('finishPlayback(id, "' + state + '")'), state);
  assert.ok(journal.includes(state) && channel.includes(state), state);
}
assert.ok(world.includes('coo_mobile.native_receipt'));
assert.ok(text(join(backend, 'src/native-events.mjs')).includes('deliver: false'));
const presets = JSON.parse(text(join(main, 'assets/title-style-presets.json')));
for (const [one, many] of Object.entries({ background: 'backgrounds', fill: 'fills', font: 'fonts', weight: 'weights' })) {
  assert.ok(Object.hasOwn(presets[many], presets.defaults[one]), 'Starpost preset ' + one);
}
for (const entry of readdirSync(join(main, 'java'), { recursive: true })) {
  assert.doesNotMatch(entry, /\.(apk|aab|p12|keystore|jks)$/i);
}
console.log(`CooDock static contracts OK · Android v88 · iOS 0.2.2 · World ${pkg.version} · tina-mobile/1`);
