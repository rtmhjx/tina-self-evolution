// Runs the actual injected WebSocket shim with a synthetic native bridge.
// It does not replace iOS/WebKit or figure-pack device testing.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../奶Coo/PetView.swift', import.meta.url), 'utf8');
const script = source.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
assert.ok(script, 'native-injected bridge script exists');
const delivered = [], timers = [];
const window = { webkit: { messageHandlers: { pet: { postMessage: event => delivered.push(event) } } } };
runInNewContext(script, { window, setTimeout: fn => timers.push(fn), JSON });
const socket = new window.WebSocket('ws://local/socket');
let opened = false, incoming = null;
socket.onopen = () => { opened = true; };
socket.onmessage = event => { incoming = JSON.parse(event.data); };
timers.shift()();
assert.equal(opened, true);
assert.equal(delivered[0].t, 'ready');
socket.send(JSON.stringify({ t: 'touch', kind: 'pet' }));
assert.equal(delivered[1].t, 'touch'); assert.equal(delivered[1].kind, 'pet');
window.cooPetReceive({ t: 'init', skin: 'fixture' });
assert.equal(incoming.t, 'init'); assert.equal(incoming.skin, 'fixture');
console.log('Injected pet bridge smoke check passed');
