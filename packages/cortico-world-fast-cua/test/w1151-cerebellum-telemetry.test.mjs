import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUserText, runCerebellumLoop } from '../src/cerebellum.mjs';
import {
  DEFAULT_AUTO_ROI_ZOOM,
  DEFAULT_GRID_OVERLAY,
  DEFAULT_MARK_LAST_ACTION,
  DEFAULT_MAX_STEPS,
  DEFAULT_OSCILLATION_WINDOW,
  DEFAULT_REPEAT_CLICK_LIMIT,
  DEFAULT_REPEAT_COORD_TOLERANCE_PX,
} from '../src/config.mjs';

function makeFakeSecret(tag = 'w1151') {
  return ['sk', tag, '0123456789abcdef'].join('-');
}

function makeMockFetch(replies) {
  let idx = 0;
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    requests.push({ url, body });
    const content = replies[Math.min(idx++, replies.length - 1)];
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
        };
      },
      async text() {
        return JSON.stringify({ choices: [{ message: { content } }] });
      },
    };
  };
  return { fetchImpl, requests };
}

function makeHashDriver(hashes) {
  const windowGeom = { id: '0x4000016', title: 'QQ', x: 100, y: 50, width: 800, height: 600 };
  let idx = 0;
  const executed = [];
  return {
    executed,
    async findWindowGeometry() {
      return windowGeom;
    },
    async captureFrame() {
      const i = idx++;
      const sha256 = hashes[Math.min(i, hashes.length - 1)];
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`w1151-frame-${i}`).toString('base64'),
        bytes: 64,
        sha256,
        imageWidth: windowGeom.width,
        imageHeight: windowGeom.height,
        cropX: windowGeom.x,
        cropY: windowGeom.y,
        cropWidth: windowGeom.width,
        cropHeight: windowGeom.height,
        screenWidth: 1280,
        screenHeight: 720,
        windowGeom,
        captureMs: 1,
      };
    },
    async executeAction(action) {
      executed.push(action);
      return { ok: true, dryRun: false, executed: true, actMs: 1 };
    },
  };
}

test('W-1151: stuck_repeat_action emits lastTransitionUnchanged=true on H0 -> H1 -> H1 while keeping sameFrame=false', async () => {
  const { fetchImpl, requests } = makeMockFetch(['«click!200,200»', '«click!200,200»', '«click!200,200»']);
  const driver = makeHashDriver(['H0-initial-frame', 'H1-stalled-frame', 'H1-stalled-frame']);
  const res = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'idempotent stall after first transition',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('h0h1h1'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck_repeat_action');
  assert.equal(res.sameFrame, false);
  assert.equal(res.lastTransitionUnchanged, true);
  assert.equal(res.stepCount, 3);
  assert.equal(res.steps[2].tripped, 'stuck_repeat_action');
  assert.equal(res.steps[2].sameFrame, false);
  assert.equal(res.steps[2].lastTransitionUnchanged, true);
  assert.match(res.error, /sameFrame:\s*false/);
  assert.match(res.error, /lastTransitionUnchanged:\s*true/);
  assert.equal(driver.executed.length, 2);

  // Step 3 prompt should contain BOTH repeatWarning and unchangedFrameNote without blank lines.
  const step3UserText = requests[2].body.messages[1].content[0].text;
  assert.match(step3UserText, /Recent actions repeated near/);
  assert.match(step3UserText, /NOTE: Frame did not change after the last action/);
  assert.equal(step3UserText.includes('\n\n'), false);
});

test('W-1151: stuck_repeat_action emits sameFrame=true and lastTransitionUnchanged=true on H0 -> H0 -> H0', async () => {
  const { fetchImpl } = makeMockFetch(['«click!200,200»', '«click!200,200»', '«click!200,200»']);
  const driver = makeHashDriver(['H0-static-frame', 'H0-static-frame', 'H0-static-frame']);
  const res = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'fully static stall',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('h0h0h0'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck_repeat_action');
  assert.equal(res.sameFrame, true);
  assert.equal(res.lastTransitionUnchanged, true);
  assert.equal(res.steps[2].sameFrame, true);
  assert.equal(res.steps[2].lastTransitionUnchanged, true);
  assert.match(res.error, /sameFrame:\s*true,\s*lastTransitionUnchanged:\s*true/);
});

test('W-1151: stuck_repeat_action emits sameFrame=false and lastTransitionUnchanged=false on H0 -> H1 -> H2 and H0 -> H1 -> H0', async () => {
  const distinctMock = makeMockFetch(['«click!200,200»', '«click!200,200»', '«click!200,200»']);
  const distinctDriver = makeHashDriver(['H0-frame', 'H1-frame', 'H2-frame']);
  const distinctRes = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'distinct frame hashes',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('h0h1h2'),
    driver: distinctDriver,
    fetchImpl: distinctMock.fetchImpl,
    maxSteps: 6,
  });

  assert.equal(distinctRes.ok, false);
  assert.equal(distinctRes.reason, 'stuck_repeat_action');
  assert.equal(distinctRes.sameFrame, false);
  assert.equal(distinctRes.lastTransitionUnchanged, false);
  assert.equal(distinctRes.steps[2].sameFrame, false);
  assert.equal(distinctRes.steps[2].lastTransitionUnchanged, false);
  assert.match(distinctRes.error, /sameFrame:\s*false,\s*lastTransitionUnchanged:\s*false/);

  // Step 3 changed (H1 -> H2), so unchangedFrameNote must NOT appear while repeatWarning does.
  const step3DistinctText = distinctMock.requests[2].body.messages[1].content[0].text;
  assert.match(step3DistinctText, /Recent actions repeated near/);
  assert.equal(step3DistinctText.includes('NOTE: Frame did not change'), false);
  assert.equal(step3DistinctText.includes('\n\n'), false);

  // Returning to H0 after H1 changed on the latest transition (H1 -> H0).
  const flipMock = makeMockFetch(['«click!200,200»', '«click!200,200»', '«click!200,200»']);
  const flipDriver = makeHashDriver(['H0-frame', 'H1-frame', 'H0-frame']);
  const flipRes = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'oscillating frame hashes',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('h0h1h0'),
    driver: flipDriver,
    fetchImpl: flipMock.fetchImpl,
    maxSteps: 6,
  });

  assert.equal(flipRes.reason, 'stuck_repeat_action');
  assert.equal(flipRes.sameFrame, false);
  assert.equal(flipRes.lastTransitionUnchanged, false);
  assert.equal(flipRes.steps[2].lastTransitionUnchanged, false);
});

test('W-1151: missing frame hashes keep sameFrame=true backward-compatible and report lastTransitionUnchanged=false', async () => {
  const { fetchImpl } = makeMockFetch(['«click!200,200»', '«click!200,200»', '«click!200,200»']);
  const driver = makeHashDriver(['', '', '']);
  const res = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'missing sha256 hashes',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('nohash'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.reason, 'stuck_repeat_action');
  assert.equal(res.sameFrame, true);
  assert.equal(res.lastTransitionUnchanged, false);
  assert.equal(res.steps[2].lastTransitionUnchanged, false);
});

test('W-1151: buildUserText renders both repeatWarning and unchangedFrameNote cleanly and single notes without blank lines', () => {
  const baseArgs = {
    goal: 'click submit',
    windowTitle: 'QQ',
    frame: { imageWidth: 800, imageHeight: 600 },
    step: 3,
    maxSteps: 6,
    recent: ['step1: click!200,200', 'step2: click!200,200'],
  };
  const repeatWarning = 'Recent actions repeated near click!200,200.';
  const unchangedFrameNote = 'NOTE: Frame did not change after the last action.';

  const bothText = buildUserText({ ...baseArgs, repeatWarning, unchangedFrameNote });
  const bothLines = bothText.split('\n');
  assert.equal(bothLines.includes(repeatWarning), true);
  assert.equal(bothLines.includes(unchangedFrameNote), true);
  assert.equal(bothLines.indexOf(unchangedFrameNote), bothLines.indexOf(repeatWarning) + 1);
  assert.equal(bothLines.some(line => line === ''), false);

  const repeatOnlyText = buildUserText({ ...baseArgs, repeatWarning, unchangedFrameNote: '' });
  assert.equal(repeatOnlyText.includes(repeatWarning), true);
  assert.equal(repeatOnlyText.includes(unchangedFrameNote), false);
  assert.equal(repeatOnlyText.split('\n').some(line => line === ''), false);

  const unchangedOnlyText = buildUserText({ ...baseArgs, repeatWarning: '', unchangedFrameNote });
  assert.equal(unchangedOnlyText.includes(repeatWarning), false);
  assert.equal(unchangedOnlyText.includes(unchangedFrameNote), true);
  assert.equal(unchangedOnlyText.split('\n').some(line => line === ''), false);
});

test('Optional repeat diagnostics have thresholds and fresh configurations have no step budget', () => {
  assert.equal(DEFAULT_REPEAT_CLICK_LIMIT, 3);
  assert.equal(DEFAULT_REPEAT_COORD_TOLERANCE_PX, 12);
  assert.equal(DEFAULT_OSCILLATION_WINDOW, 6);
  assert.equal(DEFAULT_MAX_STEPS, 0);
  assert.equal(DEFAULT_GRID_OVERLAY, false);
  assert.equal(DEFAULT_MARK_LAST_ACTION, false);
  assert.equal(DEFAULT_AUTO_ROI_ZOOM, false);
});
