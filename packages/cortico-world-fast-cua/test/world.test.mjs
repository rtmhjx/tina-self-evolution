import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import worldPlugin, {
  FastCuaWorld,
  ID,
  LABEL,
  serializeToolOutcome,
  TOOL_SPECS,
} from '../index.mjs';

function makeFakeSecret(tag = 'world') {
  return ['sk', tag, 'abcdef0123456789'].join('-');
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

function makeWorldStubDriver() {
  let frameCount = 0;
  const executed = [];
  const planned = [];
  return {
    executed,
    planned,
    async probeCapabilities() {
      return {
        ok: true,
        tools: { scrot: true, xdotool: true, xwininfo: true, ffmpeg: true },
        paths: { scrot: '/usr/bin/scrot', xdotool: '/usr/bin/xdotool', xwininfo: '/usr/bin/xwininfo', ffmpeg: '/usr/bin/ffmpeg' },
        missing: [],
      };
    },
    async findWindowGeometry(pattern) {
      if (pattern === 'QQ') {
        return { id: '0x1e00003', title: 'QQ', x: 240, y: 73, width: 800, height: 600 };
      }
      return null;
    },
    async captureFrame() {
      const idx = frameCount++;
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`img-${idx}`).toString('base64'),
        bytes: 512,
        sha256: `sha-${idx}`,
        imageWidth: 800,
        imageHeight: 600,
        cropX: 240,
        cropY: 73,
        cropWidth: 800,
        cropHeight: 600,
        screenWidth: 1280,
        screenHeight: 720,
        windowGeom: { id: '0x1e00003', title: 'QQ', x: 240, y: 73, width: 800, height: 600 },
        captureMs: 3,
      };
    },
    async executeAction(action, opts = {}) {
      if (opts.dryRun) {
        planned.push(action);
        return { ok: true, dryRun: true, executed: false, command: 'xdotool', args: ['mock'], actMs: 1 };
      }
      executed.push(action);
      return { ok: true, dryRun: false, executed: true, command: 'xdotool', args: ['mock'], actMs: 1 };
    },
  };
}

test('package.json, describe.json, ENV_PROMPT.md align with Cortico World API 6', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const desc = JSON.parse(readFileSync(fileURLToPath(new URL('../describe.json', import.meta.url)), 'utf8'));
  const envPrompt = readFileSync(fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url)), 'utf8');

  assert.equal(pkg.name, 'cortico-world-fast-cua');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, './index.mjs');
  assert.equal(pkg.exports, './index.mjs');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);

  assert.equal(worldPlugin.id, ID);
  assert.equal(worldPlugin.label, LABEL);
  assert.equal(typeof worldPlugin.defaults, 'function');
  assert.equal(typeof worldPlugin.preflight, 'function');
  assert.equal(typeof worldPlugin.create, 'function');
  assert.deepEqual(desc.tools.map(t => t.name), ['cua_status', 'cua_act', 'cua_qq_send_sticker', 'cua_locate_text', 'cua_observe_change']);
  assert.deepEqual(worldPlugin.describe.tools.map(t => t.name), TOOL_SPECS.map(t => t.name));
  assert.equal(desc.prompts[0].role, 'envPrompt');
  assert.equal(desc.prompts[0].content.trim(), envPrompt.trim());
});

test('FastCuaWorld tools cua_status, cua_act, and cua_qq_send_sticker end-to-end', async () => {
  const apiKey = makeFakeSecret('e2e');
  const server = await startMockServer([
    '«click!520,500»',
    '«done!"acted"»',
    '«click!200,520»',
    '«click!300,400»',
    '«done!"sent"»',
  ]);

  try {
    const driver = makeWorldStubDriver();
    worldPlugin.preflight({ cfg: { baseUrl: server.url, display: ':21' } });
    const world = worldPlugin.create({
      cfg: { baseUrl: server.url, display: ':21' },
      driver,
      apiKey,
    });
    assert.ok(world instanceof FastCuaWorld);

    await world.start({ name: 'mock-host' });
    assert.equal(world.started, true);
    const prompt = world.environmentPrompt();
    assert.match(prompt, /cua_qq_send_sticker/);
    assert.equal(world.systemSection(), prompt);
    assert.equal(prompt.includes(apiKey), false);

    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));
    assert.deepEqual(Object.keys(toolMap), ['cua_status', 'cua_act', 'cua_qq_send_sticker', 'cua_locate_text', 'cua_observe_change']);

    // 1. cua_status (read-only, boolean key only)
    const statusRaw = await toolMap.cua_status.handler({});
    assert.equal(typeof statusRaw, 'string');
    assert.equal(statusRaw.includes(apiKey), false);
    const status = JSON.parse(statusRaw);
    assert.equal(status.ok, true);
    assert.equal(status.display, ':21');
    assert.equal(status.toolsReady, true);
    assert.equal(status.apiKeyConfigured, true);
    assert.equal(status.windowFound, true);
    assert.equal(status.windowGeom.x, 240);

    // 2. cua_act (dryRun)
    const actRaw = await toolMap.cua_act.handler({ goal: 'open panel', maxSteps: 4, dryRun: true });
    assert.equal(typeof actRaw, 'string');
    const act = JSON.parse(actRaw);
    assert.equal(act.ok, true);
    assert.equal(act.dryRun, true);
    assert.equal(driver.executed.length, 0);
    assert.equal(driver.planned.length, 1);

    // 3. cua_qq_send_sticker
    const stickerRaw = await toolMap.cua_qq_send_sticker.handler({
      stickerHint: '猫猫/开心/点赞',
      targetChat: '测试群',
      dryRun: false,
    });
    assert.equal(typeof stickerRaw, 'string');
    assert.equal(stickerRaw.includes(apiKey), false);
    const sticker = JSON.parse(stickerRaw);
    assert.equal(sticker.ok, true);
    assert.equal(sticker.doneReason, 'sent');
    assert.equal(sticker.stickerHint, '猫猫/开心/点赞');
    assert.equal(sticker.targetChat, '测试群');
    assert.equal(driver.executed.length, 2);
    // Goal sent to mock LLM must mention stickerHint and targetChat without dictating the tab sequence
    const stickerPromptText = server.received[2].messages[1].content[0].text;
    assert.match(stickerPromptText, /猫猫\/开心\/点赞/);
    assert.match(stickerPromptText, /测试群/);
    assert.match(stickerPromptText, /Verify the recipient/);

    // Invalid display returns failed outcome via serializeToolOutcome style
    const badRes = await toolMap.cua_status.handler({ display: 'bad-display' });
    assert.equal(typeof badRes, 'object');
    assert.equal(badRes.failed, true);
    assert.equal(JSON.parse(badRes.text).ok, false);

    // Empty stickerHint returns failed outcome
    const emptySticker = await toolMap.cua_qq_send_sticker.handler({ stickerHint: '   ' });
    assert.equal(typeof emptySticker, 'object');
    assert.equal(emptySticker.failed, true);

    await world.stop();
    assert.equal(world.started, false);
  } finally {
    await server.close();
  }
});

test('serializeToolOutcome follows Cortico World convention', () => {
  assert.equal(serializeToolOutcome('plain'), 'plain');
  assert.deepEqual(serializeToolOutcome({ text: 'pass-through' }), { text: 'pass-through' });
  const okStr = serializeToolOutcome({ ok: true, value: 42 });
  assert.equal(okStr, '{"ok":true,"value":42}');
  const failObj = serializeToolOutcome({ ok: false, reason: 'boom' });
  assert.equal(failObj.failed, true);
  assert.deepEqual(JSON.parse(failObj.text), { ok: false, reason: 'boom' });
});

function makeTestJpeg(width = 960, height = 640) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function makeMinimizedQqExecStub() {
  const real21Tree = [
    'xwininfo: Window id: 0x26d (the root window) (has no name)',
    '     0x4200003 "qq": ("qq" "Qq")  22x22+0+0  +792+2',
    '     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40',
  ].join('\n');
  let mainMapped = false;
  const calls = [];
  return {
    calls,
    isMainMapped: () => mainMapped,
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      if (bin === 'which') return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
      if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
        return { stdout: real21Tree, stderr: '' };
      }
      if (bin === 'xwininfo' && args[0] === '-root') {
        return { stdout: '  Width: 1280\n  Height: 720\n', stderr: '' };
      }
      if (bin === 'xwininfo' && args[0] === '-id') {
        let state = 'IsUnMapped';
        if (args[1] === '0x4200003') state = 'IsViewable';
        if (args[1] === '0x4000016') state = mainMapped ? 'IsViewable' : 'IsUnMapped';
        return { stdout: `  Map State: ${state}\n`, stderr: '' };
      }
      if (bin === 'xdotool') {
        if (args[0] === 'windowactivate' && args[1] === '0x4000016') {
          mainMapped = true;
        }
        return { stdout: '', stderr: '' };
      }
      if (bin === 'scrot') {
        const rawPath = args[args.indexOf('-F') + 1];
        writeFileSync(rawPath, Buffer.from('stub-png'));
        return { stdout: '', stderr: '' };
      }
      if (bin === 'ffmpeg') {
        const outPath = args[args.length - 1];
        writeFileSync(outPath, makeTestJpeg(960, 640));
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected stub exec: ${bin} ${args.join(' ')}`);
    },
  };
}

test('cua_status reports hidden_minimized read-only and cua_qq_send_sticker handles dryRun vs autoActivateWindow', async () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  assert.equal(pkg.version, '4.1.0');
  assert.equal(worldPlugin.defaults().enabled, false);

  const apiKey = makeFakeSecret('activate');
  const server = await startMockServer([
    '«click!300,520»',
    '«click!420,410»',
    '«done!"sent"»',
  ]);
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1039-'));

  try {
    const stub = makeMinimizedQqExecStub();
    const world = worldPlugin.create({
      cfg: { baseUrl: server.url, display: ':21', autoActivateWindow: true },
      execFileImpl: stub.execFileImpl,
      tempDir,
      apiKey,
    });
    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));

    // 1. cua_status: strictly read-only, filters 22x22 tray icon, reports hidden_minimized
    const statusRaw = await toolMap.cua_status.handler({});
    assert.equal(typeof statusRaw, 'string');
    const status = JSON.parse(statusRaw);
    assert.equal(status.ok, true);
    assert.equal(status.windowFound, false);
    assert.equal(status.windowState, 'hidden_minimized');
    assert.equal(status.windowGeom, null);
    assert.equal(status.hiddenWindowGeom.id, '0x4000016');
    assert.equal(status.hiddenWindowGeom.width, 960);
    assert.equal(status.hiddenWindowGeom.height, 640);
    assert.equal(stub.calls.filter(c => c.bin === 'xdotool').length, 0);

    // 2. cua_qq_send_sticker with dryRun: true must not activate or click
    const dryWrap = await toolMap.cua_qq_send_sticker.handler({
      stickerHint: '猫猫点赞',
      dryRun: true,
    });
    assert.equal(typeof dryWrap, 'object');
    assert.equal(dryWrap.failed, true);
    const dryRes = JSON.parse(dryWrap.text);
    assert.equal(dryRes.ok, false);
    assert.equal(dryRes.reason, 'window_minimized_dry_run');
    assert.equal(dryRes.windowState, 'hidden_minimized');
    assert.equal(dryRes.hiddenWindowGeom.id, '0x4000016');
    assert.deepEqual(dryRes.plannedActivateArgs, ['windowactivate', '0x4000016']);
    assert.equal(stub.calls.filter(c => c.bin === 'xdotool').length, 0);
    assert.equal(stub.isMainMapped(), false);
    assert.equal(server.received.length, 0);

    // 3. cua_qq_send_sticker with dryRun: false & autoActivateWindow: true wakes 0x4000016 and completes loop
    const liveRaw = await toolMap.cua_qq_send_sticker.handler({
      stickerHint: '猫猫点赞',
      targetChat: '测试群',
      dryRun: false,
    });
    assert.equal(typeof liveRaw, 'string');
    assert.equal(liveRaw.includes(apiKey), false);
    const liveRes = JSON.parse(liveRaw);
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.reason, 'done');
    assert.equal(liveRes.doneReason, 'sent');
    assert.equal(liveRes.stepCount, 3);
    assert.deepEqual(liveRes.windowActivated, {
      id: '0x4000016',
      title: 'QQ',
      width: 960,
      height: 640,
    });
    assert.equal(stub.isMainMapped(), true);
    const xdotoolCalls = stub.calls.filter(c => c.bin === 'xdotool');
    assert.equal(xdotoolCalls.length, 3);
    assert.deepEqual(xdotoolCalls[0].args, ['windowactivate', '0x4000016']);
    assert.deepEqual(xdotoolCalls[1].args, ['mousemove', String(160 + 300), String(40 + 520), 'sleep', '0.03', 'click', '1']);
    assert.deepEqual(xdotoolCalls[2].args, ['mousemove', String(160 + 420), String(40 + 410), 'sleep', '0.03', 'click', '1']);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await server.close();
  }
});

test('cua_status smoothly falls back when stub driver only implements findWindowGeometry', async () => {
  let findCalls = 0;
  const legacyDriver = {
    async probeCapabilities() {
      return { ok: true, tools: { scrot: true, xdotool: true, xwininfo: true, ffmpeg: true }, missing: [] };
    },
    async findWindowGeometry(pattern, opts) {
      findCalls += 1;
      assert.equal(opts.minWidth, 120);
      assert.equal(opts.minHeight, 120);
      if (pattern === 'QQ') {
        return { id: '0x1e00003', title: 'QQ', x: 240, y: 73, width: 800, height: 600 };
      }
      return null;
    },
  };

  const world = worldPlugin.create({
    cfg: { display: ':21' },
    driver: legacyDriver,
    apiKey: makeFakeSecret('legacy'),
  });
  const statusFound = JSON.parse(await world.tools()[0].handler({}));
  assert.equal(statusFound.windowFound, true);
  assert.equal(statusFound.windowState, 'viewable');
  assert.equal(statusFound.hiddenWindowGeom, null);

  const statusMissing = JSON.parse(await world.tools()[0].handler({ windowTitle: 'MISSING' }));
  assert.equal(statusMissing.windowFound, false);
  assert.equal(statusMissing.windowState, 'not_found');
  assert.equal(statusMissing.hiddenWindowGeom, null);
  assert.equal(findCalls, 2);
});

test('tool specs and describe.json expose saveDebugFrames on cua_act and cua_qq_send_sticker only', () => {
  const desc = JSON.parse(readFileSync(fileURLToPath(new URL('../describe.json', import.meta.url)), 'utf8'));
  for (const list of [TOOL_SPECS, desc.tools]) {
    const map = Object.fromEntries(list.map(t => [t.name, t]));
    assert.equal('saveDebugFrames' in map.cua_status.parameters.properties, false);
    assert.equal(map.cua_act.parameters.properties.saveDebugFrames.type, 'boolean');
    assert.equal(map.cua_act.parameters.properties.saveDebugFrames.default, false);
    assert.equal(map.cua_qq_send_sticker.parameters.properties.saveDebugFrames.type, 'boolean');
    assert.equal(map.cua_qq_send_sticker.parameters.properties.saveDebugFrames.default, false);
  }
});

test('serializeToolOutcome preserves debugFramePath when truncating oversized step payloads', () => {
  const bigNoise = 'x'.repeat(3000);
  const steps = Array.from({ length: 8 }, (_, i) => ({
    step: i + 1,
    action: { type: 'click', x: i * 10, y: 20 },
    screenAction: { type: 'click', x: i * 10, y: 20 },
    captureMs: 5,
    vlmMs: 10,
    actMs: 1,
    saveFrameMs: 12,
    stepTotalMs: 20,
    normalizedScrollFrom: i === 7 ? 360 : undefined,
    executed: false,
    dryRun: true,
    debugFramePath: `/tmp/dbg/run/step-0${i + 1}-click.jpg`,
    debugFrameAnnotated: true,
    rawOutput: bigNoise,
  }));
  const out = JSON.parse(serializeToolOutcome({ ok: true, reason: 'max_steps_exceeded', steps }));
  assert.equal(out.truncated, true);
  assert.equal(out.steps.length, 6);
  assert.equal(out.steps[0].debugFramePath, '/tmp/dbg/run/step-03-click.jpg');
  assert.equal(out.steps[5].debugFramePath, '/tmp/dbg/run/step-08-click.jpg');
  assert.equal(out.steps[5].saveFrameMs, 12);
  assert.equal(out.steps[5].stepTotalMs, 20);
  assert.equal(out.steps[5].normalizedScrollFrom, 360);
});

test('FastCuaWorld cua_qq_send_sticker saves crosshair debug frames when enabled and writes zero files when disabled', async () => {
  const apiKey = makeFakeSecret('dbgworld');
  const server = await startMockServer([
    '«click!340,452»',
    '«click!420,380»',
    '«done!"sent"»',
    '«click!340,452»',
    '«done!"sent"»',
  ]);
  const baseDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1042-e2e-'));
  const debugDir = join(baseDir, 'debug');
  const tempDir = join(baseDir, 'tmp');
  const ffmpegCalls = [];
  const xdotoolCalls = [];

  try {
    const stubExec = async (bin, args) => {
      if (bin === 'which') return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
      if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
        return {
          stdout: [
            'xwininfo: Window id: 0x26d (the root window) (has no name)',
            '     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40',
          ].join('\n'),
          stderr: '',
        };
      }
      if (bin === 'xwininfo' && args[0] === '-root') return { stdout: '  Width: 1280\n  Height: 720\n', stderr: '' };
      if (bin === 'xwininfo' && args[0] === '-id') return { stdout: '  Map State: IsViewable\n', stderr: '' };
      if (bin === 'scrot') {
        writeFileSync(args[args.indexOf('-F') + 1], Buffer.from('stub-png'));
        return { stdout: '', stderr: '' };
      }
      if (bin === 'ffmpeg') {
        ffmpegCalls.push(args);
        writeFileSync(args[args.length - 1], makeTestJpeg(960, 640));
        return { stdout: '', stderr: '' };
      }
      if (bin === 'xdotool') {
        xdotoolCalls.push(args);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected exec: ${bin} ${args.join(' ')}`);
    };

    const world = worldPlugin.create({
      cfg: { baseUrl: server.url, display: ':21', debugDir, saveDebugFramesDefault: false },
      execFileImpl: stubExec,
      tempDir,
      apiKey,
    });
    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));

    // 1. saveDebugFrames: true in dryRun mode
    const dbgRaw = await toolMap.cua_qq_send_sticker.handler({
      stickerHint: '猫猫',
      dryRun: true,
      saveDebugFrames: true,
    });
    assert.equal(typeof dbgRaw, 'string');
    const dbgRes = JSON.parse(dbgRaw);
    assert.equal(dbgRes.ok, true);
    assert.equal(dbgRes.dryRun, true);
    assert.equal(dbgRes.stepCount, 3);
    assert.equal(xdotoolCalls.length, 0);
    assert.ok(typeof dbgRes.debugFramesDir === 'string' && dbgRes.debugFramesDir.startsWith(debugDir));
    assert.equal(existsSync(dbgRes.debugFramesDir), true);

    assert.equal(dbgRes.steps[0].debugFrameAnnotated, true);
    assert.equal(dbgRes.steps[1].debugFrameAnnotated, true);
    assert.equal(dbgRes.steps[2].debugFrameAnnotated, false);
    assert.ok(dbgRes.steps[0].debugFramePath.endsWith('step-01-click.jpg'));
    assert.ok(dbgRes.steps[1].debugFramePath.endsWith('step-02-click.jpg'));
    assert.ok(dbgRes.steps[2].debugFramePath.endsWith('step-03-done.jpg'));
    for (const s of dbgRes.steps) {
      assert.equal(existsSync(s.debugFramePath), true);
    }
    const crosshairCalls = ffmpegCalls.filter(a => a.includes('-vf') && a[a.indexOf('-vf') + 1].includes('drawbox='));
    assert.equal(crosshairCalls.length, 2);

    // 2. saveDebugFrames: false writes zero additional debug files or fields
    const savedDirsBefore = readdirSync(debugDir).sort();
    const ffmpegCountBefore = ffmpegCalls.length;
    const noDbgRaw = await toolMap.cua_qq_send_sticker.handler({
      stickerHint: '猫猫',
      dryRun: true,
      saveDebugFrames: false,
    });
    const noDbgRes = JSON.parse(noDbgRaw);
    assert.equal(noDbgRes.ok, true);
    assert.equal(noDbgRes.stepCount, 2);
    assert.equal('debugFramesDir' in noDbgRes, false);
    for (const s of noDbgRes.steps) {
      assert.equal('debugFramePath' in s, false);
      assert.equal('debugFrameAnnotated' in s, false);
    }
    assert.deepEqual(readdirSync(debugDir).sort(), savedDirsBefore);
    // Only the 2 captureFrame ffmpeg calls ran; zero crosshair overlay calls.
    const extraCrosshairCalls = ffmpegCalls.slice(ffmpegCountBefore)
      .filter(a => a.includes('-vf') && a[a.indexOf('-vf') + 1].includes('drawbox='));
    assert.equal(extraCrosshairCalls.length, 0);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
    await server.close();
  }
});

test('cua_status surfaces optional tools.xclip without changing toolsReady core requirements', async () => {
  const apiKey = makeFakeSecret('xclipprobe');
  const makeProbeExec = (presentBins) => async (bin, args) => {
    if (bin === 'which') {
      if (presentBins.has(args[0])) return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
      throw new Error(`not found: ${args[0]}`);
    }
    if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
      return {
        stdout: 'xwininfo: Window id: 0x26d (the root window) (has no name)\n     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40\n',
        stderr: '',
      };
    }
    if (bin === 'xwininfo' && args[0] === '-id') return { stdout: '  Map State: IsViewable\n', stderr: '' };
    throw new Error(`unexpected exec: ${bin} ${args.join(' ')}`);
  };

  const withoutXclip = worldPlugin.create({
    cfg: { display: ':21' },
    execFileImpl: makeProbeExec(new Set(['scrot', 'xdotool', 'xwininfo', 'ffmpeg'])),
    apiKey,
  });
  const statusNoXclip = JSON.parse(await withoutXclip.tools()[0].handler({}));
  assert.equal(statusNoXclip.toolsReady, true);
  assert.deepEqual(statusNoXclip.missingTools, []);
  assert.equal(statusNoXclip.tools.xclip, false);

  const withXclip = worldPlugin.create({
    cfg: { display: ':21' },
    execFileImpl: makeProbeExec(new Set(['scrot', 'xdotool', 'xwininfo', 'ffmpeg', 'xclip'])),
    apiKey,
  });
  const statusWithXclip = JSON.parse(await withXclip.tools()[0].handler({}));
  assert.equal(statusWithXclip.toolsReady, true);
  assert.deepEqual(statusWithXclip.missingTools, []);
  assert.equal(statusWithXclip.tools.xclip, true);

  const missingCore = worldPlugin.create({
    cfg: { display: ':21' },
    execFileImpl: makeProbeExec(new Set(['scrot', 'xdotool', 'xwininfo', 'xclip'])),
    apiKey,
  });
  const statusMissingCore = JSON.parse(await missingCore.tools()[0].handler({}));
  assert.equal(statusMissingCore.toolsReady, false);
  assert.deepEqual(statusMissingCore.missingTools, ['ffmpeg']);
  assert.equal(statusMissingCore.tools.xclip, true);
});

test('cua_act handles activateWindow fallback and keeps double-failure non-fatal, and routes CJK type via clipboardWriter', async () => {
  const apiKey = makeFakeSecret('w1043e2e');
  const server = await startMockServer([
    '«type!"你好世界"»',
    '«done!"typed"»',
  ]);
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1043-world-'));
  try {
    let mainMapped = false;
    let activateAttempts = 0;
    const xdotoolCalls = [];
    const pastedTexts = [];

    const stubExec = async (bin, args) => {
      if (bin === 'which') return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
      if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
        return {
          stdout: 'xwininfo: Window id: 0x26d (the root window) (has no name)\n     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40\n',
          stderr: '',
        };
      }
      if (bin === 'xwininfo' && args[0] === '-root') return { stdout: '  Width: 1280\n  Height: 720\n', stderr: '' };
      if (bin === 'xwininfo' && args[0] === '-id') {
        return { stdout: `  Map State: ${mainMapped ? 'IsViewable' : 'IsUnMapped'}\n`, stderr: '' };
      }
      if (bin === 'xdotool') {
        xdotoolCalls.push(args);
        if (args[0] === 'windowactivate') {
          activateAttempts += 1;
          throw new Error('X Error: BadMatch (X_SetInputFocus)');
        }
        if (args[0] === 'windowmap' && args[2] === 'windowraise') {
          mainMapped = true;
        }
        return { stdout: '', stderr: '' };
      }
      if (bin === 'scrot') {
        writeFileSync(args[args.indexOf('-F') + 1], Buffer.from('stub-png'));
        return { stdout: '', stderr: '' };
      }
      if (bin === 'ffmpeg') {
        writeFileSync(args[args.length - 1], makeTestJpeg(960, 640));
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected exec: ${bin} ${args.join(' ')}`);
    };

    const world = worldPlugin.create({
      cfg: { baseUrl: server.url, display: ':21', autoActivateWindow: true },
      execFileImpl: stubExec,
      clipboardWriter: async (text, opts) => {
        pastedTexts.push({ text, display: opts.display });
      },
      tempDir,
      apiKey,
    });
    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));
    const actRes = JSON.parse(await toolMap.cua_act.handler({ goal: 'type chinese greeting', dryRun: false }));
    assert.equal(actRes.ok, true);
    assert.equal(actRes.doneReason, 'typed');
    assert.equal(activateAttempts, 1);
    assert.deepEqual(xdotoolCalls[0], ['windowactivate', '0x4000016']);
    assert.deepEqual(xdotoolCalls[1], ['windowmap', '0x4000016', 'windowraise', '0x4000016']);
    assert.deepEqual(xdotoolCalls[2], ['key', '--clearmodifiers', 'ctrl+v']);
    assert.deepEqual(pastedTexts, [{ text: '你好世界', display: ':21' }]);
    assert.equal(actRes.steps[0].method, 'clipboard_paste');
    assert.deepEqual(actRes.steps[0].plannedArgs, ['key', '--clearmodifiers', 'ctrl+v']);

    // Double failure in activateWindow stays non-fatal in cua_act (returns failed wrapper JSON, does not throw)
    const alwaysFailWorld = worldPlugin.create({
      cfg: { baseUrl: server.url, display: ':21', autoActivateWindow: true },
      execFileImpl: async (bin, args) => {
        if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
          return {
            stdout: 'xwininfo: Window id: 0x26d (the root window) (has no name)\n     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40\n',
            stderr: '',
          };
        }
        if (bin === 'xwininfo' && args[0] === '-id') return { stdout: '  Map State: IsUnMapped\n', stderr: '' };
        if (bin === 'xdotool') throw new Error(`xdotool failed: ${args[0]}`);
        throw new Error(`unexpected exec: ${bin} ${args.join(' ')}`);
      },
      apiKey,
    });
    const failWrap = await alwaysFailWorld.tools()[1].handler({ goal: 'cannot activate', dryRun: false });
    assert.equal(typeof failWrap, 'object');
    assert.equal(failWrap.failed, true);
    const failRes = JSON.parse(failWrap.text);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.reason, 'window_activate_failed');
    assert.match(failRes.error, /WINDOW_ACTIVATE_FAILED/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await server.close();
  }
});
