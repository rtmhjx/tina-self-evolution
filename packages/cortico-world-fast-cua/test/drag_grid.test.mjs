import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { buildGridOverlayFilter, buildXdotoolArgs, resolveRoiCrop, sampleSmoothPath } from '../src/x11_driver.mjs';
import { runCerebellumLoop } from '../src/cerebellum.mjs';

function startMockServer(responses) {
  let idx = 0;
  const requests = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const content = responses[Math.min(idx++, responses.length - 1)];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('buildXdotoolArgs builds smooth mouse drag sequence', () => {
  const args = buildXdotoolArgs({ type: 'drag', x: 100, y: 120, toX: 200, toY: 160 });
  assert.equal(args[0], 'mousemove');
  assert.equal(args[1], '100');
  assert.equal(args[2], '120');
  assert.ok(args.includes('mousedown'));
  assert.equal(args[args.length - 2], 'mouseup');
  assert.equal(args[args.length - 1], '1');
  // Final mousemove before release lands on target (200, 160)
  const lastMoveIdx = args.lastIndexOf('mousemove');
  assert.equal(args[lastMoveIdx + 1], '200');
  assert.equal(args[lastMoveIdx + 2], '160');
});

test('buildGridOverlayFilter generates grid, ruler labels, and lastAction markers', () => {
  const filter = buildGridOverlayFilter(600, 400, {
    gridStepPx: 100,
    gridOverlay: true,
    lastAction: { type: 'drag', x: 50, y: 60, toX: 250, toY: 180 },
  });
  assert.ok(filter.includes('drawgrid=w=100:h=100:t=1:c=cyan@0.32'));
  assert.ok(filter.includes("text='100'"));
  assert.ok(filter.includes("text='300'"));
  assert.ok(filter.includes('color=lime@0.95'));
  assert.ok(filter.includes('color=red@0.95'));
});

test('runCerebellumLoop maps drag coordinates and passes gridOverlay/markLastAction to captureFrame', async () => {
  const server = await startMockServer([
    '«drag!100,150,300,250»',
    '«done!"traced"»',
  ]);
  const captureCalls = [];
  const executedActions = [];
  const driver = {
    async findWindowGeometry() {
      return { id: '0x100', title: 'Canvas', x: 50, y: 40, width: 800, height: 600 };
    },
    async captureFrame(opts) {
      captureCalls.push(opts);
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: 'AAAA',
        sha256: `hash-${captureCalls.length}`,
        imageWidth: 400,
        imageHeight: 300,
        cropX: 50,
        cropY: 40,
        cropWidth: 800,
        cropHeight: 600,
        screenWidth: 1280,
        screenHeight: 720,
      };
    },
    async executeAction(action) {
      executedActions.push(action);
      return { ok: true, executed: true, actMs: 12 };
    },
  };
  try {
    const res = await runCerebellumLoop({
      goal: 'trace line',
      windowTitle: 'Canvas',
      driver,
      baseUrl: server.url,
      apiKey: 'test-key-123456',
      maxSteps: 4,
      gridOverlay: true,
      gridStepPx: 100,
      markLastAction: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'done');
    assert.equal(executedActions.length, 1);
    // 2x scale + window offset (50, 40)
    assert.deepEqual(executedActions[0], {
      type: 'drag',
      x: 50 + 200,
      y: 40 + 300,
      toX: 50 + 600,
      toY: 40 + 500,
    });
    assert.equal(captureCalls.length, 2);
    assert.equal(captureCalls[0].gridOverlay, true);
    assert.equal(captureCalls[0].gridStepPx, 100);
    assert.equal(captureCalls[0].lastAction, null);
    assert.deepEqual(captureCalls[1].lastAction, { type: 'drag', x: 100, y: 150, toX: 300, toY: 250 });
    const userMsgText = server.requests[0].messages[1].content[0].text;
    assert.ok(userMsgText.includes('Coordinate grid overlay is active'));
  } finally {
    await server.close();
  }
});

test('parseRil and buildXdotoolArgs support multi-point path gesture', async () => {
  const { parseRil, formatRilSummary } = await import('../src/ril.mjs');
  const parsed = parseRil('«path!10,20,60,30,110,80»', { width: 400, height: 300 });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action.type, 'path');
  assert.equal(parsed.action.points.length, 3);
  assert.equal(parsed.action.x, 10);
  assert.equal(parsed.action.y, 20);
  assert.equal(parsed.action.toX, 110);
  assert.equal(parsed.action.toY, 80);
  assert.equal(formatRilSummary(parsed.action), 'path!10,20,60,30,110,80');

  const args = buildXdotoolArgs(parsed.action);
  assert.equal(args[0], 'mousemove');
  assert.equal(args[1], '10');
  assert.equal(args[2], '20');
  assert.ok(args.includes('mousedown'));
  assert.equal(args[args.length - 2], 'mouseup');
  const lastMoveIdx = args.lastIndexOf('mousemove');
  assert.equal(args[lastMoveIdx + 1], '110');
  assert.equal(args[lastMoveIdx + 2], '80');
});

test('resolveRoiCrop clamps window-relative ROI and sampleSmoothPath preserves endpoints', () => {
  const crop = resolveRoiCrop(
    { x: 100, y: 120, w: 200, h: 180 },
    { x: 50, y: 40, width: 660, height: 670 },
    { width: 1280, height: 720 },
  );
  assert.deepEqual(crop, { x: 150, y: 160, width: 200, height: 180 });

  const clamped = resolveRoiCrop(
    { x: 600, y: 600, width: 200, height: 200 },
    { x: 50, y: 40, width: 660, height: 670 },
    { width: 1280, height: 720 },
  );
  assert.deepEqual(clamped, { x: 650, y: 640, width: 60, height: 70 });

  const sampled = sampleSmoothPath([
    { x: 10, y: 10 },
    { x: 60, y: 40 },
    { x: 110, y: 10 },
  ]);
  assert.ok(sampled.length > 3);
  assert.deepEqual(sampled[0], { x: 10, y: 10 });
  assert.deepEqual(sampled[sampled.length - 1], { x: 110, y: 10 });
});
