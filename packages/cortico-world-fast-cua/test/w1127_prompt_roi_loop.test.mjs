import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FastCuaWorld, TOOL_SPECS } from '../index.mjs';
import { runCerebellumLoop } from '../src/cerebellum.mjs';

function makeFakeSecret(tag = 'w1127') {
  return ['sk', tag, 'abcdef0123456789'].join('-');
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
          usage: { prompt_tokens: 50, completion_tokens: 6, total_tokens: 56 },
        };
      },
      async text() {
        return JSON.stringify({ choices: [{ message: { content } }] });
      },
    };
  };
  return { fetchImpl, requests };
}

function makeLoopStubDriver({ hashes = ['h1', 'h2', 'h3', 'h4', 'h5'], width = 800, height = 600 } = {}) {
  let frameIdx = 0;
  const captureCalls = [];
  const executed = [];
  return {
    captureCalls,
    executed,
    async probeCapabilities() {
      return { ok: true, tools: { scrot: true, xdotool: true, xwininfo: true, ffmpeg: true }, missing: [] };
    },
    async findWindowGeometry() {
      return { id: '0x1e00003', title: 'QQ', x: 100, y: 50, width, height };
    },
    async captureFrame(opts = {}) {
      captureCalls.push(opts);
      const idx = frameIdx++;
      const hash = hashes[Math.min(idx, hashes.length - 1)];
      const roi = opts.roi || null;
      const cropX = roi ? roi.x1 : 100;
      const cropY = roi ? roi.y1 : 50;
      const cropWidth = roi ? (roi.x2 - roi.x1) : width;
      const cropHeight = roi ? (roi.y2 - roi.y1) : height;
      const scale = roi && opts.upscale ? 2 : 1;
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`frame-${idx}`).toString('base64'),
        bytes: 256,
        sha256: hash,
        imageWidth: cropWidth * scale,
        imageHeight: cropHeight * scale,
        cropX,
        cropY,
        cropWidth,
        cropHeight,
        screenWidth: 1920,
        screenHeight: 1080,
        windowGeom: { id: '0x1e00003', title: 'QQ', x: 100, y: 50, width, height },
        captureMs: 2,
      };
    },
    async executeAction(action, opts = {}) {
      executed.push({ action, opts });
      return { ok: true, executed: !opts.dryRun, dryRun: Boolean(opts.dryRun), actMs: 1 };
    },
  };
}

async function startMockServer(replies) {
  let idx = 0;
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const content = replies[Math.min(idx++, replies.length - 1)];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 60, completion_tokens: 5, total_tokens: 65 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
    received,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('W-1127: TOOL_SPECS and describe.json expose roi and upscale on cua_act', () => {
  const actSpec = TOOL_SPECS.find(t => t.name === 'cua_act');
  assert.ok(actSpec);
  assert.ok(actSpec.parameters.properties.roi);
  assert.equal(actSpec.parameters.properties.roi.anyOf.length, 2);
  assert.equal(actSpec.parameters.properties.upscale.type, 'boolean');
  assert.equal(actSpec.parameters.properties.upscale.default, false);

  const desc = JSON.parse(readFileSync(fileURLToPath(new URL('../describe.json', import.meta.url)), 'utf8'));
  const descAct = desc.tools.find(t => t.name === 'cua_act');
  assert.ok(descAct.parameters.properties.roi);
  assert.equal(descAct.parameters.properties.upscale.type, 'boolean');
  assert.equal(descAct.parameters.properties.upscale.default, false);
});

test('W-1127: cua_act validates roi (string/array/invalid) and forwards roi+upscale with screen coordinate mapping', async () => {
  const apiKey = makeFakeSecret('roi');
  const server = await startMockServer([
    '«click!200,100»',
    '«done!"clicked_str_roi"»',
    '«click!100,100»',
    '«done!"clicked_arr_roi"»',
  ]);
  try {
    const driver = makeLoopStubDriver({ hashes: ['r1', 'r2', 'r3', 'r4'] });
    const world = new FastCuaWorld({
      cfg: { baseUrl: server.url, model: 'test-vlm', dryRunDefault: false },
      apiKey,
      driver,
    });

    const badRes = await world.handleAct({ goal: 'bad roi', roi: '300,200,100,200' });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.reason, 'invalid_roi');
    assert.equal(driver.captureCalls.length, 0);

    const badArr = await world.handleAct({ goal: 'bad roi arr', roi: [10, 20, 30] });
    assert.equal(badArr.ok, false);
    assert.equal(badArr.reason, 'invalid_roi');

    const strRes = await world.handleAct({
      goal: 'click zoomed button',
      roi: '300,400,500,500',
      upscale: true,
      maxSteps: 4,
    });
    assert.equal(strRes.ok, true);
    assert.equal(strRes.doneReason, 'clicked_str_roi');
    assert.deepEqual(driver.captureCalls[0].roi, { x1: 300, y1: 400, x2: 500, y2: 500, width: 200, height: 100, param: '300,400,500,500' });
    assert.equal(driver.captureCalls[0].upscale, true);
    assert.equal(driver.executed[0].action.x, 400);
    assert.equal(driver.executed[0].action.y, 450);
    assert.match(server.received[0].messages[1].content[0].text, /Zoomed ROI view/);

    const arrRes = await world.handleAct({
      goal: 'click array roi',
      roi: [120, 80, 320, 280],
      maxSteps: 4,
    });
    assert.equal(arrRes.ok, true);
    assert.equal(arrRes.doneReason, 'clicked_arr_roi');
    assert.deepEqual(driver.captureCalls[2].roi, { x1: 120, y1: 80, x2: 320, y2: 280, width: 200, height: 200, param: '120,80,320,280' });
    assert.equal(driver.captureCalls[2].upscale, undefined);
    assert.equal(driver.executed[1].action.x, 220);
    assert.equal(driver.executed[1].action.y, 180);
  } finally {
    await server.close();
  }
});

test('W-1127: SYSTEM_PROMPT includes grid/marker and unchanged-frame rules and UNKNOWN_VERB hint lists path', async () => {
  const { fetchImpl, requests } = makeMockFetch([
    '«bogus!123»',
    '«done!"recovered"»',
  ]);
  const driver = makeLoopStubDriver({ hashes: ['p1', 'p2'] });
  const res = await runCerebellumLoop({
    goal: 'test prompt and parse hint',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('sys'),
    driver,
    fetchImpl,
    maxSteps: 4,
  });
  assert.equal(res.ok, true);
  const sysPrompt = requests[0].body.messages[0].content;
  assert.match(sysPrompt, /pixel grid|previous-action marker/i);
  assert.match(sysPrompt, /magenta=click\/move, green->red=drag/);
  assert.match(sysPrompt, /frame did not change/i);
  assert.equal(res.steps[0].parseError, 'UNKNOWN_VERB');
  assert.match(res.steps[0].parseHint, /drag\/path\/type/);
  assert.match(requests[1].body.messages[1].content[0].text, /invalid\(UNKNOWN_VERB\).*path/);
});

test('W-1127/W-1151: unchanged-frame note is injected after non-wait action, suppressed after wait, and retained alongside repeatWarning', async () => {
  const { fetchImpl, requests } = makeMockFetch([
    '«click!120,120»',
    '«click!122,121»',
    '«wait!200»',
    '«click!300,300»',
    '«done!"ok"»',
  ]);
  const driver = makeLoopStubDriver({ hashes: ['same-hash'] });
  const res = await runCerebellumLoop({
    goal: 'test unchanged frame hint',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('unchanged'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });
  assert.equal(res.ok, true);
  const userTexts = requests.map(r => r.body.messages[1].content[0].text);

  assert.equal(userTexts[0].includes('Frame did not change'), false);
  assert.match(userTexts[1], /NOTE: Frame did not change after the last action/);
  assert.match(userTexts[2], /WARNING: The previous action did not complete the goal\. Do NOT repeat/);
  assert.match(userTexts[2], /NOTE: Frame did not change after the last action/);
  assert.equal(userTexts[3].includes('NOTE: Frame did not change'), false);
  assert.match(userTexts[4], /NOTE: Frame did not change after the last action/);
});

test('W-1127: A-B-A early oscillation warning enables step-4 recovery while preserving stuck_oscillation on A-B-A-B', async () => {
  const recMock = makeMockFetch([
    '«click!100,100»',
    '«click!400,300»',
    '«click!99,101»',
    '«done!"recovered_from_aba"»',
  ]);
  const recDriver = makeLoopStubDriver({ hashes: ['a1', 'a2', 'a3', 'a4'] });
  const recRes = await runCerebellumLoop({
    goal: 'recover on ABA warning',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('aba-rec'),
    driver: recDriver,
    fetchImpl: recMock.fetchImpl,
    maxSteps: 6,
  });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.doneReason, 'recovered_from_aba');
  const recUsers = recMock.requests.map(r => r.body.messages[1].content[0].text);
  assert.equal(recUsers[2].includes('A-B-A oscillation'), false);
  assert.match(recUsers[3], /WARNING: Possible A-B-A oscillation detected.*Do NOT return to/);

  const tripMock = makeMockFetch([
    '«click!100,100»',
    '«click!400,300»',
    '«click!99,101»',
    '«click!398,301»',
  ]);
  const tripDriver = makeLoopStubDriver({ hashes: ['b1', 'b2', 'b3', 'b4'] });
  const tripRes = await runCerebellumLoop({
    goal: 'trip on ABAB',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('aba-trip'),
    driver: tripDriver,
    fetchImpl: tripMock.fetchImpl,
    maxSteps: 6,
  });
  assert.equal(tripRes.ok, false);
  assert.equal(tripRes.reason, 'stuck_oscillation');
  assert.equal(tripRes.stepCount, 4);
  assert.equal(tripRes.steps[3].tripped, 'stuck_oscillation');
  assert.match(tripMock.requests[3].body.messages[1].content[0].text, /WARNING: Possible A-B-A oscillation detected/);
});