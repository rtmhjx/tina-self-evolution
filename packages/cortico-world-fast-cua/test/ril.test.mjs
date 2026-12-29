import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRilSummary, mapImageToScreen, parseRil } from '../src/ril.mjs';

test('parseRil supports all bracketed RIL verbs', () => {
  assert.deepEqual(parseRil('«click!120,340»').action, { type: 'click', x: 120, y: 340 });
  assert.deepEqual(parseRil('«dblclick!10,20»').action, { type: 'dblclick', x: 10, y: 20 });
  assert.deepEqual(parseRil('«rightclick!50,60»').action, { type: 'rightclick', x: 50, y: 60 });
  assert.deepEqual(parseRil('«move!7,8»').action, { type: 'move', x: 7, y: 8 });
  assert.deepEqual(parseRil('«drag!10,20,110,220»').action, { type: 'drag', x: 10, y: 20, toX: 110, toY: 220 });
  assert.deepEqual(parseRil('«type!"hello \\"world\\""»').action, { type: 'type', text: 'hello "world"' });
  assert.deepEqual(parseRil('«key!Return»').action, { type: 'key', key: 'Return' });
  assert.deepEqual(parseRil('«key!ctrl+v»').action, { type: 'key', key: 'ctrl+v' });
  assert.deepEqual(parseRil('«scroll!-3»').action, { type: 'scroll', dy: -3 });
  assert.deepEqual(parseRil('«scroll!5»').action, { type: 'scroll', dy: 5 });
  assert.deepEqual(parseRil('«wait!350»').action, { type: 'wait', ms: 350 });
  assert.deepEqual(parseRil('«done!"sent"»').action, { type: 'done', reason: 'sent' });
  assert.deepEqual(parseRil('«fail!"sticker_not_found"»').action, { type: 'fail', reason: 'sticker_not_found' });
});

test('parseRil tolerates omitted guillemets and simple wrapping', () => {
  const bare = parseRil('click!790,503');
  assert.equal(bare.ok, true);
  assert.equal(bare.usedBrackets, false);
  assert.deepEqual(bare.action, { type: 'click', x: 790, y: 503 });

  const doneBare = parseRil('  done!"sent"  ');
  assert.equal(doneBare.ok, true);
  assert.deepEqual(doneBare.action, { type: 'done', reason: 'sent' });

  const fenced = parseRil('```text\nclick!100,200\n```');
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.action, { type: 'click', x: 100, y: 200 });

  const inlineCode = parseRil('`key!Escape`');
  assert.equal(inlineCode.ok, true);
  assert.deepEqual(inlineCode.action, { type: 'key', key: 'Escape' });
});

test('parseRil rejects invalid syntax, unknown verbs, and out-of-bounds coordinates', () => {
  const cases = [
    ['', 'EMPTY_OUTPUT'],
    ['hello world', 'MISSING_BANG'],
    ['«click!10,20', 'UNTERMINATED_COMMAND'],
    ['«click!1,2» «click!3,4»', 'MULTIPLE_COMMANDS'],
    ['line1\nline2', 'EXPECTED_SINGLE_LINE'],
    ['«hover!1,2»', 'UNKNOWN_VERB'],
    ['«drag!1,2»', 'INVALID_COORDS'],
    ['«drag!1,2,3,-4»', 'COORD_OUT_OF_BOUNDS'],
    ['«click!»', 'MISSING_ARG'],
    ['«click!10»', 'INVALID_COORDS'],
    ['«click!abc,20»', 'INVALID_COORDS'],
    ['«click!-5,20»', 'COORD_OUT_OF_BOUNDS'],
    ['«click!20000,10»', 'COORD_OUT_OF_BOUNDS'],
    ['«type!unquoted»', 'INVALID_STRING_ARG'],
    ['«type!"bad"junk"»', 'INVALID_STRING_ARG'],
    ['«key!-flag»', 'INVALID_KEY'],
    ['«key!Return;rm»', 'INVALID_KEY'],
    ['«scroll!999»', 'SCROLL_OUT_OF_BOUNDS'],
    ['«wait!-10»', 'WAIT_OUT_OF_BOUNDS'],
    ['«wait!20000»', 'WAIT_OUT_OF_BOUNDS'],
  ];

  for (const [input, expectedCode] of cases) {
    const res = parseRil(input);
    assert.equal(res.ok, false, `expected failure for ${JSON.stringify(input)}`);
    assert.equal(res.errorCode, expectedCode, `expected ${expectedCode} for ${JSON.stringify(input)}, got ${res.errorCode}`);
  }

  const bounded = parseRil('click!801,200', { width: 800, height: 600 });
  assert.equal(bounded.ok, false);
  assert.equal(bounded.errorCode, 'COORD_OUT_OF_BOUNDS');

  const edge = parseRil('click!800,600', { width: 800, height: 600 });
  assert.equal(edge.ok, true);
});

test('mapImageToScreen accurately maps resized window crops and clamps bounds', () => {
  const mapped = mapImageToScreen(200, 150, {
    imageWidth: 400,
    imageHeight: 300,
    windowGeom: { x: 240, y: 73, width: 800, height: 600 },
    screenWidth: 1280,
    screenHeight: 720,
  });
  assert.equal(mapped.x, 240 + 400);
  assert.equal(mapped.y, 73 + 300);
  assert.equal(mapped.clamped, false);
  assert.equal(mapped.scaleX, 2);
  assert.equal(mapped.scaleY, 2);

  // Clamp high edge to window max (winX + winW - 1, winY + winH - 1)
  const clampedHigh = mapImageToScreen(400, 300, {
    imageWidth: 400,
    imageHeight: 300,
    windowGeom: { x: 240, y: 73, width: 800, height: 600 },
    screenWidth: 1280,
    screenHeight: 720,
  });
  assert.equal(clampedHigh.x, 1039);
  assert.equal(clampedHigh.y, 672);
  assert.equal(clampedHigh.clamped, true);

  // Clamp to screen bounds if window extends past screen edge
  const clampedScreen = mapImageToScreen(790, 590, {
    imageWidth: 800,
    imageHeight: 600,
    windowGeom: { x: 600, y: 200, width: 800, height: 600 },
    screenWidth: 1280,
    screenHeight: 720,
  });
  assert.equal(clampedScreen.x, 1279);
  assert.equal(clampedScreen.y, 719);
  assert.equal(clampedScreen.clamped, true);
});

test('formatRilSummary produces compact strings', () => {
  assert.equal(formatRilSummary({ type: 'click', x: 10, y: 20 }), 'click!10,20');
  assert.equal(formatRilSummary({ type: 'drag', x: 10, y: 20, toX: 30, toY: 40 }), 'drag!10,20,30,40');
  assert.equal(formatRilSummary({ type: 'key', key: 'Return' }), 'key!Return');
  assert.equal(formatRilSummary({ type: 'done', reason: 'sent' }), 'done!"sent"');
});

test('parseRil keeps scroll strict by default and normalizes WHEEL_DELTA values when clampScroll is true', () => {
  // Default strict mode rejects > 100
  for (const raw of ['«scroll!360»', '«scroll!-500»', '«scroll!999»']) {
    const strict = parseRil(raw);
    assert.equal(strict.ok, false);
    assert.equal(strict.errorCode, 'SCROLL_OUT_OF_BOUNDS');
  }
  assert.equal(parseRil('«scroll!360»', { clampScroll: false }).errorCode, 'SCROLL_OUT_OF_BOUNDS');

  // Opt-in normalization for common pixel / WHEEL_DELTA magnitudes (100 < |dy| <= 2400)
  const cases = [
    ['«scroll!360»', 3, 360],
    ['«scroll!-500»', -4, -500],
    ['«scroll!2400»', 10, 2400],
    ['«scroll!-2400»', -10, -2400],
    ['«scroll!101»', 1, 101],
    ['«scroll!-101»', -1, -101],
  ];
  for (const [input, expectedDy, expectedFrom] of cases) {
    const res = parseRil(input, { clampScroll: true });
    assert.equal(res.ok, true, `expected ok for ${input}`);
    assert.deepEqual(res.action, { type: 'scroll', dy: expectedDy });
    assert.equal(res.normalizedScrollFrom, expectedFrom);
  }

  // Values within [-100..100] are untouched (no normalizedScrollFrom)
  const normal = parseRil('«scroll!100»', { clampScroll: true });
  assert.equal(normal.ok, true);
  assert.deepEqual(normal.action, { type: 'scroll', dy: 100 });
  assert.equal('normalizedScrollFrom' in normal, false);

  // Absurd magnitudes (> 2400) still rejected even with clampScroll: true
  for (const raw of ['«scroll!2401»', '«scroll!-2401»', '«scroll!99999»']) {
    const res = parseRil(raw, { clampScroll: true });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'SCROLL_OUT_OF_BOUNDS');
  }
});
