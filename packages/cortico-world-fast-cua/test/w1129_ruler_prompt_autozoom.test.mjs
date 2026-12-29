import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FastCuaWorld, TOOL_SPECS } from '../index.mjs';
import {
  buildSystemPrompt,
  buildUserText,
  computeAutoRoiRect,
  runCerebellumLoop,
  SYSTEM_PROMPT,
} from '../src/cerebellum.mjs';
import {
  DEFAULT_AUTO_ROI_HEIGHT,
  DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX,
  DEFAULT_AUTO_ROI_WIDTH,
  DEFAULT_AUTO_ROI_ZOOM,
  DEFAULT_ROI_MAX_HEIGHT,
  defaults,
  resolveSettings,
} from '../src/config.mjs';
import { mapImageToScreen } from '../src/ril.mjs';
import { createWinHttpDriver } from '../src/win_http_driver.mjs';
import {
  buildGridOverlayFilter,
  computeUpscaleTarget,
  createX11Driver,
  qualityToFfmpegQscale,
} from '../src/x11_driver.mjs';

function makeFakeSecret(tag = 'w1129') {
  return ['sk', tag, 'abcdef0123456789'].join('-');
}

function makeTestJpeg(width, height) {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;
  buf[22] = 0xff;
  buf[23] = 0xd9;
  return buf;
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

function makeFullScreenStubDriver({
  fullHashes = ['f1', 'f2', 'f3', 'f4'],
  zoomHashes = ['z1', 'z2'],
  screenWidth = 1920,
  screenHeight = 1080,
  failZoomOnce = false,
} = {}) {
  let fullIdx = 0;
  let zoomIdx = 0;
  let zoomFailed = false;
  const captureCalls = [];
  const executed = [];
  return {
    captureCalls,
    executed,
    async probeCapabilities() {
      return { ok: true, tools: { win_http_bridge: true, ffmpeg: true }, missing: [] };
    },
    async probeWindowState() {
      return {
        viewable: {
          id: 'desktop',
          hwnd: '0x0',
          title: 'desktop',
          x: 0,
          y: 0,
          width: screenWidth,
          height: screenHeight,
          fullScreen: true,
        },
        hidden: null,
        candidatesCount: 1,
      };
    },
    async findWindowGeometry() {
      return {
        id: 'desktop',
        hwnd: '0x0',
        title: 'desktop',
        x: 0,
        y: 0,
        width: screenWidth,
        height: screenHeight,
        fullScreen: true,
      };
    },
    async captureFrame(opts = {}) {
      captureCalls.push(opts);
      const roi = opts.roi || null;
      if (roi && failZoomOnce && !zoomFailed) {
        zoomFailed = true;
        throw new Error('simulated zoom failure');
      }
      if (roi) {
        const cropX = roi.x ?? roi.x1 ?? 0;
        const cropY = roi.y ?? roi.y1 ?? 0;
        const cropWidth = roi.width ?? (roi.x2 - roi.x1);
        const cropHeight = roi.height ?? (roi.y2 - roi.y1);
        const idx = zoomIdx++;
        const hash = zoomHashes[Math.min(idx, zoomHashes.length - 1)];
        const imageWidth = opts.upscale ? 1024 : cropWidth;
        const imageHeight = opts.upscale ? Math.round((cropHeight * (1024 / cropWidth)) / 2) * 2 : cropHeight;
        return {
          ok: true,
          mimeType: 'image/jpeg',
          base64: Buffer.from(`zoom-${idx}`).toString('base64'),
          bytes: 256,
          sha256: hash,
          imageWidth,
          imageHeight,
          cropX,
          cropY,
          cropWidth,
          cropHeight,
          screenWidth,
          screenHeight,
          roiApplied: true,
          upscaleApplied: Boolean(opts.upscale),
          overlayApplied: Boolean(opts.gridOverlay),
          windowGeom: opts.windowGeom || null,
          captureMs: 3,
        };
      }
      const idx = fullIdx++;
      const hash = fullHashes[Math.min(idx, fullHashes.length - 1)];
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`full-${idx}`).toString('base64'),
        bytes: 512,
        sha256: hash,
        imageWidth: 1024,
        imageHeight: 576,
        cropX: 0,
        cropY: 0,
        cropWidth: screenWidth,
        cropHeight: screenHeight,
        screenWidth,
        screenHeight,
        roiApplied: false,
        upscaleApplied: false,
        overlayApplied: Boolean(opts.gridOverlay),
        windowGeom: opts.windowGeom || null,
        captureMs: 2,
      };
    },
    async executeAction(action, opts = {}) {
      executed.push({ action, opts });
      return { ok: true, executed: !opts.dryRun, dryRun: Boolean(opts.dryRun), actMs: 1 };
    },
  };
}

test('W-1129: buildGridOverlayFilter right-edge threshold prevents truncating 1000 on w=1024', () => {
  const f1024 = buildGridOverlayFilter(1024, 576, { gridStepPx: 100, gridOverlay: true });
  for (const label of [0, 100, 200, 300, 400, 500, 600, 700, 800, 900]) {
    assert.ok(f1024.includes(`text='${label}'`), `expected label ${label} in 1024px grid`);
  }
  assert.equal(f1024.includes("text='1000'"), false, '1000 must not be drawn when w=1024 (w-44=980)');

  const f1044 = buildGridOverlayFilter(1044, 576, { gridStepPx: 100, gridOverlay: true });
  assert.ok(f1044.includes("text='1000'"), '1000 should fit when w=1044 (w-44=1000)');
});

test('W-1129: ROI upscale enforces both maxWidth and maxHeight=640 across config, x11_driver, and win_http_driver', async () => {
  assert.equal(DEFAULT_ROI_MAX_HEIGHT, 640);
  assert.equal(DEFAULT_AUTO_ROI_ZOOM, false);
  assert.equal(DEFAULT_AUTO_ROI_WIDTH, 640);
  assert.equal(DEFAULT_AUTO_ROI_HEIGHT, 360);
  assert.equal(DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX, 24);
  assert.equal(defaults().roiMaxHeight, 640);
  assert.equal(defaults().autoRoiZoomDefault, false);
  assert.equal(resolveSettings({ cfg: { roiMaxHeight: 500 } }).roiMaxHeight, 500);

  // bunny_aftersales ROI (460x380): previously blew up to 1024x850; now capped at 774x640
  const tallPlan = computeUpscaleTarget(460, 380, 1024, 640);
  assert.equal(tallPlan.widthLimited, false);
  assert.equal(tallPlan.targetW, 774);
  assert.equal(tallPlan.targetH, 640);
  assert.equal(tallPlan.filter, 'scale=-2:640:flags=lanczos');

  // 16:9 autoRoiZoom ROI (640x360): stays width-limited at 1024x576
  const widePlan = computeUpscaleTarget(640, 360, 1024, 640);
  assert.equal(widePlan.widthLimited, true);
  assert.equal(widePlan.targetW, 1024);
  assert.equal(widePlan.targetH, 576);
  assert.equal(widePlan.filter, 'scale=1024:-2:flags=lanczos');

  // Custom maxHeight honored
  const customPlan = computeUpscaleTarget(460, 380, 1024, 500);
  assert.equal(customPlan.targetH, 500);
  assert.equal(customPlan.filter, 'scale=-2:500:flags=lanczos');

  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1129-drivers-'));
  try {
    // 1. x11_driver caps tall ROI to height 640 and uses unified qscale=6 for jpegQuality=75
    const x11FfmpegCalls = [];
    const x11Driver = createX11Driver({
      display: ':21',
      tempDir,
      execFileImpl: async (bin, args) => {
        if (bin === 'xwininfo') return { stdout: '  Width: 1920\n  Height: 1080\n', stderr: '' };
        if (bin === 'scrot') {
          writeFileSync(args[args.length - 1], makeTestJpeg(1920, 1080));
          return { stdout: '', stderr: '' };
        }
        if (bin === 'ffmpeg') {
          x11FfmpegCalls.push(args);
          writeFileSync(args[args.length - 1], makeTestJpeg(774, 640));
          return { stdout: '', stderr: '' };
        }
        throw new Error(`unexpected ${bin}`);
      },
    });
    const x11Frame = await x11Driver.captureFrame({
      roi: { x: 1460, y: 80, width: 460, height: 380 },
      maxWidth: 1024,
      jpegQuality: 75,
    });
    assert.equal(x11Frame.imageWidth, 774);
    assert.equal(x11Frame.imageHeight, 640);
    const x11Vf = x11FfmpegCalls[0][x11FfmpegCalls[0].indexOf('-vf') + 1];
    assert.match(x11Vf, /crop=460:380:1460:80,scale=-2:640:flags=lanczos/);
    const x11Qv = x11FfmpegCalls[0][x11FfmpegCalls[0].indexOf('-q:v') + 1];
    assert.equal(x11Qv, '6');

    // 2. win_http_driver caps tall ROI to height 640 and uses identical qscale=6 for jpegQuality=75
    const winFfmpegCalls = [];
    let bridgeResponse = { width: 460, height: 380, orig_width: 460, orig_height: 380, crop_x: 1460, crop_y: 80 };
    const winDriver = createWinHttpDriver({
      winBridgeUrl: 'http://127.0.0.1:19999',
      winBridgeToken: 'tok-w1129-test',
      tempDir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            ...bridgeResponse,
            format: 'jpeg',
            base64: makeTestJpeg(bridgeResponse.width, bridgeResponse.height).toString('base64'),
          });
        },
      }),
      execFileImpl: async (bin, args) => {
        assert.equal(bin, 'ffmpeg');
        winFfmpegCalls.push(args);
        writeFileSync(args[args.length - 1], makeTestJpeg(774, 640));
        return { stdout: '', stderr: '' };
      },
    });
    const winFrame = await winDriver.captureFrame({
      screenGeom: { width: 1920, height: 1080 },
      roi: { x: 1460, y: 80, width: 460, height: 380 },
      maxWidth: 1024,
      jpegQuality: 75,
    });
    assert.equal(winFrame.upscaleApplied, true);
    assert.equal(winFrame.imageWidth, 774);
    assert.equal(winFrame.imageHeight, 640);
    const winVf = winFfmpegCalls[0][winFfmpegCalls[0].indexOf('-vf') + 1];
    assert.equal(winVf, 'scale=-2:640:flags=lanczos');
    const winQv = winFfmpegCalls[0][winFfmpegCalls[0].indexOf('-q:v') + 1];
    assert.equal(winQv, x11Qv);
    const mapped = mapImageToScreen(387, 320, winFrame);
    assert.equal(mapped.x, 1690);
    assert.equal(mapped.y, 270);

    // Pre-tall bridge response (1024x850) is also constrained down to maxHeight=640
    bridgeResponse = { width: 1024, height: 850, orig_width: 460, orig_height: 380, crop_x: 1460, crop_y: 80 };
    const downFrame = await winDriver.captureFrame({
      screenGeom: { width: 1920, height: 1080 },
      roi: { x: 1460, y: 80, width: 460, height: 380 },
      maxWidth: 1024,
      jpegQuality: 75,
    });
    assert.equal(downFrame.upscaleApplied, true);
    assert.equal(winFfmpegCalls[1][winFfmpegCalls[1].indexOf('-vf') + 1], 'scale=-2:640:flags=lanczos');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('W-1129: qualityToFfmpegQscale matches across x11_driver and win_http_driver for all qualities', async () => {
  assert.equal(qualityToFfmpegQscale(75), 6);
  assert.equal(qualityToFfmpegQscale(100), 2);
  assert.equal(qualityToFfmpegQscale(20), 16);

  const winSrc = readFileSync(fileURLToPath(new URL('../src/win_http_driver.mjs', import.meta.url)), 'utf8');
  assert.equal(winSrc.includes('function qualityToFfmpegQscale'), false, 'win_http_driver must reuse shared qscale helper');

  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1129-qscale-'));
  try {
    for (const q of [20, 50, 75, 85, 100]) {
      let x11Qv = null;
      let winQv = null;
      const x11Driver = createX11Driver({
        display: ':21',
        tempDir,
        execFileImpl: async (bin, args) => {
          if (bin === 'xwininfo') return { stdout: '  Width: 1280\n  Height: 720\n', stderr: '' };
          if (bin === 'scrot') {
            writeFileSync(args[args.length - 1], makeTestJpeg(1280, 720));
            return { stdout: '', stderr: '' };
          }
          if (bin === 'ffmpeg') {
            x11Qv = args[args.indexOf('-q:v') + 1];
            writeFileSync(args[args.length - 1], makeTestJpeg(1024, 576));
            return { stdout: '', stderr: '' };
          }
          throw new Error(`unexpected ${bin}`);
        },
      });
      await x11Driver.captureFrame({ jpegQuality: q });

      const winDriver = createWinHttpDriver({
        winBridgeUrl: 'http://127.0.0.1:19999',
        winBridgeToken: 'tok-w1129-q',
        tempDir,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              ok: true,
              width: 800,
              height: 450,
              orig_width: 800,
              orig_height: 450,
              format: 'jpeg',
              base64: makeTestJpeg(800, 450).toString('base64'),
            });
          },
        }),
        execFileImpl: async (bin, args) => {
          assert.equal(bin, 'ffmpeg');
          winQv = args[args.indexOf('-q:v') + 1];
          writeFileSync(args[args.length - 1], makeTestJpeg(800, 450));
          return { stdout: '', stderr: '' };
        },
      });
      await winDriver.captureFrame({ jpegQuality: q, gridOverlay: true });

      assert.equal(x11Qv, String(qualityToFfmpegQscale(q)), `x11 qv mismatch for quality=${q}`);
      assert.equal(winQv, x11Qv, `x11/win_http qv mismatch for quality=${q}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('W-1129: SYSTEM_PROMPT stays exported and buildSystemPrompt dynamically slims while preserving guillemets', () => {
  assert.equal(typeof SYSTEM_PROMPT, 'string');
  assert.equal(SYSTEM_PROMPT.length, 1172);

  const pBase = buildSystemPrompt({});
  assert.ok(pBase.includes('«click!x,y»'), 'guillemets must remain in example');
  assert.ok(pBase.length < 400, `expected compact base prompt < 400 chars, got ${pBase.length}`);
  assert.equal(pBase.includes('path!'), false);
  assert.equal(pBase.includes('magenta'), false);
  assert.equal(pBase.includes('green->red'), false);
  assert.equal(pBase.includes('ROI zoom:'), false);
  assert.equal(pBase.includes('Grid:'), false);

  const pGrid = buildSystemPrompt({ gridOverlay: true });
  assert.equal(pGrid.split('\n').length, pBase.split('\n').length + 1);
  assert.match(pGrid, /top X.*left Y/i);
  assert.match(pGrid, /do not snap upward/i);
  assert.equal(pGrid.includes('ROI zoom:'), false);

  const pRoi = buildSystemPrompt({ roiActive: true });
  assert.equal(pRoi.split('\n').length, pBase.split('\n').length + 1);
  assert.match(pRoi, /never default to frame center/i);

  const pMark = buildSystemPrompt({ markLastAction: true });
  assert.equal(pMark.split('\n').length, pBase.split('\n').length + 1);
  assert.match(pMark, /magenta=click\/move, green->red=drag/);

  const pPath = buildSystemPrompt({ allowPath: true });
  assert.equal(pPath.split('\n').length, pBase.split('\n').length + 1);
  assert.match(pPath, /«path!x1,y1,\.\.\.»/);
  assert.match(pPath, /2-40 pts/);

  const pAll = buildSystemPrompt({ gridOverlay: true, markLastAction: true, roiActive: true, allowPath: true });
  assert.ok(pAll.includes('«click!x,y»'));
  assert.ok(pAll.length < SYSTEM_PROMPT.length);

  const uRoiGrid = buildUserText({
    goal: 'click item',
    windowTitle: 'desktop',
    frame: { imageWidth: 1024, imageHeight: 576 },
    step: 2,
    maxSteps: 6,
    recent: [],
    roiActive: true,
    gridOverlay: true,
    gridStepPx: 100,
  });
  assert.match(uRoiGrid, /Zoomed ROI view.*do not default to frame center/i);
  assert.match(uRoiGrid, /Coordinate grid overlay is active.*do not snap y upward/i);
});

test('W-1129: TOOL_SPECS and describe.json expose autoRoiZoom default false and computeAutoRoiRect clamps to bounds', () => {
  const actSpec = TOOL_SPECS.find(t => t.name === 'cua_act');
  assert.equal(actSpec.parameters.properties.autoRoiZoom.type, 'boolean');
  assert.equal(actSpec.parameters.properties.autoRoiZoom.default, false);

  const desc = JSON.parse(readFileSync(fileURLToPath(new URL('../describe.json', import.meta.url)), 'utf8'));
  const descAct = desc.tools.find(t => t.name === 'cua_act');
  assert.equal(descAct.parameters.properties.autoRoiZoom.type, 'boolean');
  assert.equal(descAct.parameters.properties.autoRoiZoom.default, false);

  // Center of 1920x1080
  assert.deepEqual(
    computeAutoRoiRect({ x: 960, y: 540 }, { screenWidth: 1920, screenHeight: 1080 }),
    { x: 640, y: 360, width: 640, height: 360, x1: 640, y1: 360, x2: 1280, y2: 720, param: '640,360,1280,720' },
  );
  // Bottom-right corner clamps cleanly while preserving 640x360 size
  assert.deepEqual(
    computeAutoRoiRect({ x: 1723, y: 965 }, { screenWidth: 1920, screenHeight: 1080 }),
    { x: 1280, y: 720, width: 640, height: 360, x1: 1280, y1: 720, x2: 1920, y2: 1080, param: '1280,720,1920,1080' },
  );
  // Top-left corner clamps to (0,0)
  assert.deepEqual(
    computeAutoRoiRect({ x: 40, y: 30 }, { screenWidth: 1920, screenHeight: 1080 }),
    { x: 0, y: 0, width: 640, height: 360, x1: 0, y1: 0, x2: 640, y2: 360, param: '0,0,640,360' },
  );
  // Windowed mode emits window-relative x,y and screen-space x1,y1,x2,y2
  assert.deepEqual(
    computeAutoRoiRect(
      { x: 200, y: 150 },
      { screenWidth: 1920, screenHeight: 1080, windowGeom: { x: 100, y: 50, width: 800, height: 600 } },
    ),
    { x: 0, y: 0, width: 640, height: 360, x1: 100, y1: 50, x2: 740, y2: 410, param: '100,50,740,410' },
  );
  // Small viewport shrinks ROI to viewport size
  assert.deepEqual(
    computeAutoRoiRect({ x: 200, y: 150 }, { screenWidth: 400, screenHeight: 300 }),
    { x: 0, y: 0, width: 400, height: 300, x1: 0, y1: 0, x2: 400, y2: 300, param: '0,0,400,300' },
  );
});

test('W-1129: autoRoiZoom triggers on unchangedFrame, zooms clamped 640x360 with upscale+grid, then reverts to full frame', async () => {
  const apiKey = makeFakeSecret('az-unchanged');
  // Step 1: full frame 1024x576 click (918,483) -> screen (1721,906)
  // Step 2: unchanged full frame triggers clamped ROI (1280,720,640,360) upscaled to 1024x576;
  //         zoomed click (709,392) -> screen (1280 + 709*640/1024, 720 + 392*360/576) = (1723,965)
  // Step 3: reverted full frame -> done
  const { fetchImpl, requests } = makeMockFetch([
    '«click!918,483»',
    '«click!709,392»',
    '«done!"zoom_fixed_click"»',
  ]);
  const driver = makeFullScreenStubDriver({
    fullHashes: ['same-h1', 'same-h1', 'after-h2'],
    zoomHashes: ['zoom-h1'],
  });
  const world = new FastCuaWorld({
    cfg: { driver: 'win_http', baseUrl: 'http://127.0.0.1:9999/v1/chat/completions', model: 'test-vlm' },
    apiKey,
    driver,
    fetchImpl,
  });

  const res = await world.handleAct({
    goal: 'click ITEM button',
    autoRoiZoom: true,
    markLastAction: true,
    maxSteps: 5,
  });
  assert.equal(res.ok, true);
  assert.equal(res.doneReason, 'zoom_fixed_click');
  assert.equal(res.stepCount, 3);

  // Capture sequence: [step1 full, step2 full (triggers unchanged), step2 zoom, step3 full (reverted)]
  assert.equal(driver.captureCalls.length, 4);
  assert.equal(driver.captureCalls[0].roi, undefined);
  assert.equal(driver.captureCalls[1].roi, undefined);
  assert.deepEqual(driver.captureCalls[2].roi, {
    x: 1280,
    y: 720,
    width: 640,
    height: 360,
    x1: 1280,
    y1: 720,
    x2: 1920,
    y2: 1080,
    param: '1280,720,1920,1080',
  });
  assert.equal(driver.captureCalls[2].upscale, true);
  assert.equal(driver.captureCalls[2].gridOverlay, true);
  assert.equal(driver.captureCalls[2].maxHeight, 640);
  assert.equal(driver.captureCalls[2].markLastAction, false);
  assert.equal(driver.captureCalls[2].lastAction, null);
  assert.equal(driver.captureCalls[3].roi, undefined);
  assert.equal(driver.captureCalls[3].gridOverlay, false);
  assert.equal(driver.captureCalls[3].upscale, undefined);

  assert.equal(res.steps[0].autoRoiZoom, undefined);
  assert.equal(res.steps[1].autoRoiZoom.trigger, 'unchanged_frame');
  assert.equal(res.steps[2].autoRoiZoom, undefined);

  assert.equal(driver.executed[0].action.x, 1721);
  assert.equal(driver.executed[0].action.y, 906);
  assert.equal(driver.executed[1].action.x, 1723);
  assert.equal(driver.executed[1].action.y, 965);

  // Step 2 prompt receives ROI + grid anti-drift instructions
  const step2User = requests[1].body.messages[1].content[0].text;
  assert.match(step2User, /Zoomed ROI view.*do not default to frame center/i);
  assert.match(step2User, /Coordinate grid overlay is active.*do not snap y upward/i);
  assert.match(step2User, /NOTE: Frame did not change after the last action/);
  const step3User = requests[2].body.messages[1].content[0].text;
  assert.equal(step3User.includes('Zoomed ROI view'), false);
  assert.equal(step3User.includes('Coordinate grid overlay is active'), false);
});

test('W-1129: autoRoiZoom triggers on 2 consecutive clicks <= 24px, works with compactPrompt, and reverts after success', async () => {
  // Step 1: full-frame click (512, 288) -> screen (960, 540)
  // Step 2: full-frame (new hash h2) click (520, 294) -> screen (975, 551); dist=hypot(15,11)=18.6px <= 24px
  // Step 3: directly captures ROI (655, 371, 640, 360) with upscale+grid, click (512, 288) -> screen (975, 551)
  // Step 4: reverted full-frame -> done
  const { fetchImpl, requests } = makeMockFetch([
    '«click!512,288»',
    '«click!520,294»',
    '«click!640,360»',
    '«done!"pair_zoom_ok"»',
  ]);
  const driver = makeFullScreenStubDriver({
    fullHashes: ['p1', 'p2', 'p3'],
    zoomHashes: ['pz1'],
  });
  const res = await runCerebellumLoop({
    goal: 'double-check tight click',
    windowTitle: 'desktop',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('az-pair'),
    driver,
    fetchImpl,
    autoRoiZoom: true,
    compactPrompt: true,
    maxSteps: 6,
  });

  assert.equal(res.ok, true);
  assert.equal(res.doneReason, 'pair_zoom_ok');
  assert.equal(res.stepCount, 4);

  // Only 1 capture call on step 3 (direct ROI zoom without redundant full capture)
  assert.equal(driver.captureCalls.length, 4);
  assert.equal(driver.captureCalls[0].roi, undefined);
  assert.equal(driver.captureCalls[1].roi, undefined);
  assert.deepEqual(driver.captureCalls[2].roi, {
    x: 655,
    y: 371,
    width: 640,
    height: 360,
    x1: 655,
    y1: 371,
    x2: 1295,
    y2: 731,
    param: '655,371,1295,731',
  });
  assert.equal(driver.captureCalls[2].upscale, true);
  assert.equal(driver.captureCalls[2].gridOverlay, true);
  assert.equal(driver.captureCalls[3].roi, undefined);

  assert.equal(res.steps[2].autoRoiZoom.trigger, 'repeat_click_24px');
  assert.equal(res.steps[3].autoRoiZoom, undefined);

  // Dynamic compact prompt expands ONLY on zoomed step 3 and shrinks back on step 4
  const sys0 = requests[0].body.messages[0].content;
  const sys2 = requests[2].body.messages[0].content;
  const sys3 = requests[3].body.messages[0].content;
  assert.equal(sys0.includes('ROI zoom:'), false);
  assert.equal(sys0.includes('Grid:'), false);
  assert.match(sys2, /ROI zoom:/);
  assert.match(sys2, /Grid:/);
  assert.equal(sys3.includes('ROI zoom:'), false);
  assert.equal(sys3.includes('Grid:'), false);
});

test('W-1129: autoRoiZoom stays disabled by default, respects explicit roi, and fails open on zoom capture error', async () => {
  // 1. Disabled by default (unchangedFrame does NOT trigger zoom)
  const offMock = makeMockFetch(['«click!500,300»', '«done!"ok"»']);
  const offDriver = makeFullScreenStubDriver({ fullHashes: ['u1', 'u1'] });
  const offRes = await runCerebellumLoop({
    goal: 'default off',
    windowTitle: 'desktop',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('az-off'),
    driver: offDriver,
    fetchImpl: offMock.fetchImpl,
    maxSteps: 4,
  });
  assert.equal(offRes.ok, true);
  assert.equal(offDriver.captureCalls.length, 2);
  assert.equal(offDriver.captureCalls[1].roi, undefined);
  assert.equal('autoRoiZoom' in offRes.steps[1], false);

  // 2. Explicit roi suppresses autoRoiZoom
  const explicitRoi = { x: 100, y: 100, width: 400, height: 300 };
  const expMock = makeMockFetch(['«click!200,150»', '«done!"ok"»']);
  const expDriver = makeFullScreenStubDriver({ fullHashes: ['e1', 'e1'], zoomHashes: ['ez1', 'ez1'] });
  const expRes = await runCerebellumLoop({
    goal: 'explicit roi',
    windowTitle: 'desktop',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('az-exp'),
    driver: expDriver,
    fetchImpl: expMock.fetchImpl,
    roi: explicitRoi,
    autoRoiZoom: true,
    maxSteps: 4,
  });
  assert.equal(expRes.ok, true);
  assert.equal(expDriver.captureCalls.length, 2);
  assert.deepEqual(expDriver.captureCalls[1].roi, explicitRoi);
  assert.equal('autoRoiZoom' in expRes.steps[1], false);

  // 3. Fail-open when zoom re-capture throws
  const failMock = makeMockFetch(['«click!500,300»', '«done!"fallback_ok"»']);
  const failDriver = makeFullScreenStubDriver({ fullHashes: ['x1', 'x1'], failZoomOnce: true });
  const failRes = await runCerebellumLoop({
    goal: 'fail open zoom',
    windowTitle: 'desktop',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('az-failopen'),
    driver: failDriver,
    fetchImpl: failMock.fetchImpl,
    autoRoiZoom: true,
    maxSteps: 4,
  });
  assert.equal(failRes.ok, true);
  assert.equal(failRes.doneReason, 'fallback_ok');
  assert.equal(failDriver.captureCalls.length, 3);
  assert.equal('autoRoiZoom' in failRes.steps[1], false);
});
