import test from 'node:test';
import assert from 'node:assert/strict';
import { bodyRect, createFloat, createPhoneFloor, stableRect } from '../app/float.js';

const box = { x: 80, y: 160, w: 120, h: 130 };
const layout = { box, hit: [{ x: 140, y: 225, r: 50 }] };

test('body intersects the pack hit circles, box and viewport without the in-app enlargement', () => {
  assert.deepEqual(bodyRect(layout, 390, 854), { x: 90, y: 175, w: 100, h: 100 });
  assert.deepEqual(bodyRect(layout, 128, 226), { x: 90, y: 175, w: 38, h: 51 });
  assert.deepEqual(bodyRect({ box, hit: [{ x: 140, y: 225, r: 300 }] }, 390, 854), box);
  for (const it of [null, { box, hit: [] }, { box, hit: [{ x: 0, y: 0, r: 15 }] },
    { box, hit: [{ x: NaN, y: 225, r: 20 }] }]) assert.equal(bodyRect(it, 390, 854), null);
});

test('edge deadband stops idle jitter, follows cumulative motion, delayed shrink and immediate hide', () => {
  const state = {};
  let last = box;
  for (let i = 0; i < 600; i++) {
    last = stableRect(last, { ...box, x: box.x + (i % 5) - 2, h: box.h + (i % 3) - 1 }, state, i * 16);
    assert.equal(last, box);
  }
  for (let i = 1; i <= 4; i++) last = stableRect(last, { ...box, x: box.x + i }, state, 10000 + i);
  assert.equal(last.x, box.x + 4);
  const smaller = { ...last, w: last.w - 8 };
  assert.equal(stableRect(last, smaller, state, 10100), last);
  assert.equal(stableRect(last, smaller, state, 10200), last);
  assert.equal(stableRect(last, smaller, state, 10300), smaller);
  assert.equal(stableRect(smaller, null, state, 10301), null);
});

test('IME progress follows opening, ignores pixel noise, reverses falls and resets on exit', () => {
  const f = createPhoneFloor();
  for (const gap of [15, 80, 175, 255, 310]) {
    f.receive(gap, true);
    assert.equal(f.step(1 / 60), gap);
  }
  f.receive(309, false);
  assert.equal(f.step(.04), 310);
  f.receive(0, false);
  const down = f.step(.03);
  assert.ok(down < 310 && down > 300);
  f.receive(350, true);
  assert.equal(f.step(.02), 350);
  f.receive(0, true);
  let prev = 350;
  for (let i = 0; i < 45; i++) {
    const next = f.step(1 / 60);
    assert.ok(next >= 0 && next <= prev);
    prev = next;
  }
  assert.equal(prev, 0);
  f.receive(260, false);
  assert.ok(f.step(.02) < 260);
  assert.equal(f.step(.02, true), 260);
  for (const v of [NaN, -1, Infinity]) f.receive(v, true);
  assert.equal(f.step(.02), 260);
  f.reset();
  assert.equal(f.step(0), 0);
});

test('phone layout coalesces wakes, separates controls, freezes during hold and cleans up', t => {
  const raf = new Map(), timers = new Map(), listeners = new Set();
  let id = 0;
  const boxEl = (left, top, width, height) => ({
    hidden: false, matches: () => false, querySelector: () => null,
    getBoundingClientRect: () => ({ left, top, width, height }),
  });
  const parts = [boxEl(10, 36, 180, 50), boxEl(0, 0, 0, 0), boxEl(15, 145, 48, 162), boxEl(220, 145, 48, 219)];
  parts[0].querySelector = () => boxEl(200, 36, 26, 26);
  const stage = { layout: structuredClone(layout), held: false };
  const frames = [];
  const events = { addEventListener: (e, fn) => listeners.add(e), removeEventListener: e => listeners.delete(e) };
  const mocks = {
    ...events, document: { ...events, hidden: false }, innerWidth: 390, innerHeight: 854,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { raf.set(++id, fn); return id; }, cancelAnimationFrame: i => raf.delete(i),
    setTimeout: fn => { timers.set(++id, fn); return id; }, clearTimeout: i => timers.delete(i),
  };
  for (const [k,v] of Object.entries(mocks)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, k, descriptor); else delete globalThis[k]; });
    globalThis[k] = v;
  }
  function tick(time) {
    assert.equal(raf.size, 1);
    const [i,fn] = [...raf][0]; raf.delete(i); fn(time);
    assert.equal(timers.size, 1);
  }
  const f = createFloat({ stage, parts, frame: v => frames.push(v) });
  f.start(1);
  for (let i = 0; i < 60; i++) f.wake();
  tick(0);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].pet, bodyRect(layout,390,854));
  assert.deepEqual(frames[0].ui.map(x=>x?.w), [180,undefined,48,48,26]);
  assert.equal(frames[0].viewportH, 854);
  f.wake(); tick(40);
  assert.equal(frames.length, 1);
  stage.held = true;
  stage.layout.hit[0].x += 70;
  parts[0].hidden = true;
  f.wake(); tick(80);
  assert.equal(frames.length, 1);
  stage.held = false;
  f.wake(); tick(120);
  assert.equal(frames.length, 2);
  assert.equal(frames.at(-1).ui[0], null);
  assert.equal(frames.at(-1).ui[4], null);
  assert.notDeepEqual(frames.at(-1).pet, frames[0].pet);
  stage.layout = null;
  f.wake(); tick(180);
  assert.equal(frames.at(-1).pet, null);
  f.refresh(); tick(210);
  assert.equal(frames.length, 4);
  f.start(2); tick(240);
  assert.equal(frames.at(-1).session, 2);
  f.wake(); f.stop(); f.wake();
  assert.equal(raf.size + timers.size + listeners.size, 0);
});
