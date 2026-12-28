import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildQqStickerGoal,
  probeTargetWindow,
  resolveApiKey,
  runCerebellumLoop,
} from './src/cerebellum.mjs';
import {
  clampMaxSteps,
  defaults,
  ID,
  LABEL,
  parseCropRect,
  resolveSettings,
  validateDisplay,
} from './src/config.mjs';
import { observeFrameChanges } from './src/montage.mjs';
import { locateTextInImage } from './src/ocr_locate.mjs';
import { TOOL_SPECS, TOOL_SUMMARIES } from './src/tool-specs.mjs';
import { createWinHttpDriver, resolveWinBridgeToken } from './src/win_http_driver.mjs';
import { createX11Driver } from './src/x11_driver.mjs';

const MAX_TOOL_RETURN_CHARS = 15800;
const envPromptPath = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const ENV_PROMPT_TEMPLATE = readFileSync(envPromptPath, 'utf8');

function formatStatusSummary(settings, runtimeProbe) {
  const keyState = runtimeProbe?.apiKeyConfigured === true
    ? 'key configured'
    : (runtimeProbe?.apiKeyConfigured === false ? 'key absent' : 'key unchecked');
  if (settings.driver === 'win_http') {
    const bridgeState = runtimeProbe?.toolsReady === true
      ? 'bridge ready'
      : (runtimeProbe?.toolsReady === false ? 'bridge unavailable' : 'bridge unchecked');
    return `win_http/${bridgeState}/${keyState}/${settings.model}`;
  }
  const toolsState = runtimeProbe?.toolsReady === true
    ? 'X11 ready'
    : (runtimeProbe?.toolsReady === false ? `X11 missing(${(runtimeProbe.missingTools || []).join(',')})` : 'X11 unchecked');
  return `${settings.display}/${toolsState}/${keyState}/${settings.model}`;
}

export function serializeToolOutcome(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && typeof result.text === 'string' && !('ok' in result)) {
    return result;
  }
  let text = JSON.stringify(result ?? { ok: false, errorCode: 'EMPTY_RESULT' });
  if (text.length > MAX_TOOL_RETURN_CHARS && result && typeof result === 'object' && Array.isArray(result.steps)) {
    const compact = {
      ...result,
      steps: result.steps.slice(-6).map(s => ({
        step: s.step,
        action: s.action,
        screenAction: s.screenAction,
        captureMs: s.captureMs,
        vlmMs: s.vlmMs,
        actMs: s.actMs,
        ...(s.saveFrameMs !== undefined ? { saveFrameMs: s.saveFrameMs } : {}),
        ...(s.stepTotalMs !== undefined ? { stepTotalMs: s.stepTotalMs } : {}),
        executed: s.executed,
        dryRun: s.dryRun,
        tripped: s.tripped,
        parseError: s.parseError,
        ...(s.normalizedScrollFrom !== undefined ? { normalizedScrollFrom: s.normalizedScrollFrom } : {}),
        ...(s.debugFramePath !== undefined ? { debugFramePath: s.debugFramePath } : {}),
      })),
      truncated: true,
    };
    text = JSON.stringify(compact);
  }
  if (result && typeof result === 'object' && result.ok === false) {
    return { text, failed: true };
  }
  return text;
}

export class FastCuaWorld {
  constructor(ctx = {}) {
    this.id = ID;
    this.ctx = ctx;
    this.settings = resolveSettings(ctx);
    this.driver = ctx.driver || (
      this.settings.driver === 'win_http'
        ? createWinHttpDriver({
            winBridgeUrl: this.settings.winBridgeUrl,
            winBridgeToken: ctx.winBridgeToken || this.settings.winBridgeToken,
            winBridgeTokenFile: this.settings.winBridgeTokenFile,
            uiaBridgeUrl: this.settings.uiaBridgeUrl,
            uiaBridgeToken: ctx.uiaBridgeToken || this.settings.uiaBridgeToken,
            uiaBridgeTokenFile: this.settings.uiaBridgeTokenFile,
            ppocrEnabled: this.settings.ppocrEnabled,
            ocrBackend: this.settings.ocrBackend,
            ppocrClient: ctx.ppocrClient,
            ppocrPython: this.settings.ppocrPython,
            ppocrModelDir: this.settings.ppocrModelDir,
            ppocrDetWidth: this.settings.ppocrDetWidth,
            ppocrDetHeight: this.settings.ppocrDetHeight,
            ppocrThreads: this.settings.ppocrThreads,
            ppocrMaxBoxes: this.settings.ppocrMaxBoxes,
            ppocrDetThr: this.settings.ppocrDetThr,
            ppocrTimeoutMs: this.settings.ppocrTimeoutMs,
            ppocrIdleTimeoutMs: this.settings.ppocrIdleTimeoutMs,
            frameReuseTtlMs: this.settings.frameReuseTtlMs,
            display: this.settings.display,
            fetchImpl: ctx.winBridgeFetchImpl,
            execFileImpl: ctx.execFileImpl,
            tempDir: ctx.tempDir,
          })
        : createX11Driver({
            display: this.settings.display,
            execFileImpl: ctx.execFileImpl,
            clipboardWriter: ctx.clipboardWriter,
            tempDir: ctx.tempDir,
          })
    );
    this.fetchImpl = ctx.fetchImpl || globalThis.fetch;
    this.started = false;
    this.host = null;
    this._activeControllers = new Set();
    this.runtimeProbe = {
      toolsReady: null,
      missingTools: [],
      apiKeyConfigured: null,
      windowFound: null,
    };
  }

  refreshSettings() {
    this.settings = resolveSettings(this.ctx);
    return this.settings;
  }

  _hasApiKey(settings) {
    return Boolean(resolveApiKey({
      apiKey: this.ctx.apiKey,
      secretProvider: typeof this.ctx?.secret === 'function' ? name => this.ctx.secret(name) : undefined,
      apiKeyEnv: settings.apiKeyEnv,
      envFilePath: settings.envFilePath,
    }));
  }

  _hasWinBridgeToken(settings) {
    return Boolean(resolveWinBridgeToken({
      winBridgeToken: this.ctx.winBridgeToken || settings.winBridgeToken,
      winBridgeTokenFile: settings.winBridgeTokenFile,
    }));
  }

  _checkDriverArg(args, settings) {
    if (args.driver !== undefined && String(args.driver).trim().toLowerCase() !== settings.driver) {
      return {
        ok: false,
        reason: 'driver_mismatch',
        error: `Requested driver "${args.driver}" does not match configured driver "${settings.driver}"`,
      };
    }
    return null;
  }

  webUi() {
    return { config: [], promptDocs: [{
      key: 'worlds.fast-cua.envPrompt', role: 'envPrompt', title: 'Fast CUA', path: envPromptPath,
      vars: [{ name: 'fastCua.status', description: 'Driver, model and readiness' }],
    }] };
  }

  envPromptVars() {
    const settings = this.refreshSettings();
    this.runtimeProbe.apiKeyConfigured = this._hasApiKey(settings);
    return {
      'fastCua.status': formatStatusSummary(settings, this.runtimeProbe),
    };
  }

  environmentPrompt() {
    const vars = this.envPromptVars();
    return ENV_PROMPT_TEMPLATE
      .replaceAll('{{fastCua.status}}', vars['fastCua.status'])
      .trim();
  }

  // Compatibility alias for callers referring to the world's prompt section as systemSection.
  systemSection() {
    return this.environmentPrompt();
  }

  async handleStatus(args = {}) {
    const settings = this.refreshSettings();
    const mismatch = this._checkDriverArg(args, settings);
    if (mismatch) return mismatch;
    const display = args.display ? validateDisplay(args.display) : settings.display;
    const windowTitle = typeof args.windowTitle === 'string' && args.windowTitle.trim()
      ? args.windowTitle.trim()
      : settings.windowTitle;

    const capabilities = await this.driver.probeCapabilities();
    const apiKeyConfigured = this._hasApiKey(settings);
    let windowGeom = null;
    let hiddenWindowGeom = null;
    let windowState = 'not_found';
    let windowProbeError = null;
    try {
      const probe = await probeTargetWindow(this.driver, windowTitle, {
        display,
        minWindowWidth: settings.minWindowWidth,
        minWindowHeight: settings.minWindowHeight,
      });
      windowState = probe.windowState;
      windowGeom = probe.windowGeom;
      hiddenWindowGeom = probe.windowState === 'hidden_minimized' ? probe.hiddenWindowGeom : null;
    } catch (err) {
      windowProbeError = err?.message || String(err);
    }

    this.runtimeProbe.toolsReady = capabilities.ok;
    this.runtimeProbe.missingTools = capabilities.missing;
    this.runtimeProbe.apiKeyConfigured = apiKeyConfigured;
    this.runtimeProbe.windowFound = Boolean(windowGeom);

    return {
      ok: true,
      driver: settings.driver,
      ...(settings.driver === 'win_http' ? {
        winBridgeUrl: settings.winBridgeUrl,
        winBridgeTokenConfigured: this._hasWinBridgeToken(settings),
      } : {}),
      display,
      windowTitle,
      tools: capabilities.tools,
      toolsReady: capabilities.ok,
      missingTools: capabilities.missing,
      apiKeyConfigured,
      baseUrl: settings.baseUrl,
      model: settings.model,
      windowFound: Boolean(windowGeom),
      windowState,
      windowGeom: windowGeom || null,
      hiddenWindowGeom: windowState === 'hidden_minimized' ? hiddenWindowGeom : null,
      ...(windowProbeError ? { windowProbeError } : {}),
    };
  }

  async _runLoopWithLifecycle(params) {
    const controller = new AbortController();
    this._activeControllers.add(controller);
    try {
      return await runCerebellumLoop({
        ...params,
        signal: controller.signal,
      });
    } finally {
      this._activeControllers.delete(controller);
    }
  }

  async handleAct(args = {}) {
    const settings = this.refreshSettings();
    const mismatch = this._checkDriverArg(args, settings);
    if (mismatch) return mismatch;
    const display = args.display ? validateDisplay(args.display) : settings.display;
    const windowTitle = typeof args.windowTitle === 'string' && args.windowTitle.trim()
      ? args.windowTitle.trim()
      : settings.windowTitle;
    const maxSteps = clampMaxSteps(args.maxSteps, settings.maxSteps);
    const dryRun = args.dryRun !== undefined ? Boolean(args.dryRun) : settings.dryRunDefault;
    const saveDebugFrames = Boolean(args.saveDebugFrames ?? settings.saveDebugFramesDefault);
    const gridOverlay = args.gridOverlay !== undefined ? Boolean(args.gridOverlay) : settings.gridOverlayDefault;
    const gridStepPx = args.gridStepPx !== undefined ? args.gridStepPx : settings.gridStepPx;
    const markLastAction = args.markLastAction !== undefined ? Boolean(args.markLastAction) : settings.markLastActionDefault;
    let roi = null;
    if (args.roi !== undefined && args.roi !== null) {
      try {
        roi = parseCropRect(args.roi);
      } catch (err) {
        return {
          ok: false,
          reason: 'invalid_roi',
          error: err?.message || String(err),
        };
      }
    }
    const upscale = args.upscale !== undefined ? Boolean(args.upscale) : undefined;
    const autoRoiZoom = args.autoRoiZoom !== undefined ? Boolean(args.autoRoiZoom) : settings.autoRoiZoomDefault;

    return this._runLoopWithLifecycle({
      goal: args.goal,
      fastTarget: args.fastTarget,
      windowTitle,
      display,
      maxSteps,
      dryRun,
      saveDebugFrames,
      gridOverlay,
      gridStepPx,
      markLastAction,
      roi,
      upscale,
      autoRoiZoom,
      roiMaxHeight: settings.roiMaxHeight,
      asyncDebugFrames: settings.asyncDebugFrames,
      clampScroll: settings.clampScroll,
      debugDir: settings.debugDir,
      driver: this.driver,
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: this.ctx.apiKey,
      secretProvider: typeof this.ctx?.secret === 'function' ? name => this.ctx.secret(name) : undefined,
      apiKeyEnv: settings.apiKeyEnv,
      envFilePath: settings.envFilePath,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature,
      stepTimeoutMs: settings.stepTimeoutMs,
      maxFrameWidth: settings.maxFrameWidth,
      jpegQuality: settings.jpegQuality,
      minWindowWidth: settings.minWindowWidth,
      minWindowHeight: settings.minWindowHeight,
      autoActivateWindow: settings.autoActivateWindow,
      frameReuseTtlMs: args.frameReuseTtlMs !== undefined ? args.frameReuseTtlMs : settings.frameReuseTtlMs,
      fetchImpl: this.fetchImpl,
    });
  }

  async handleQqSendSticker(args = {}) {
    const settings = this.refreshSettings();
    const stickerHint = String(args.stickerHint || '').trim();
    if (!stickerHint) {
      return {
        ok: false,
        reason: 'invalid_sticker_hint',
        error: 'stickerHint is required',
      };
    }
    const targetChat = typeof args.targetChat === 'string' ? args.targetChat.trim() : '';
    const display = args.display ? validateDisplay(args.display) : settings.display;
    const maxSteps = clampMaxSteps(args.maxSteps, settings.qqStickerMaxSteps);
    const dryRun = args.dryRun !== undefined ? Boolean(args.dryRun) : settings.dryRunDefault;
    const saveDebugFrames = Boolean(args.saveDebugFrames ?? settings.saveDebugFramesDefault);
    const goal = buildQqStickerGoal(stickerHint, targetChat);

    const res = await this._runLoopWithLifecycle({
      goal,
      windowTitle: 'QQ',
      display,
      maxSteps,
      dryRun,
      saveDebugFrames,
      gridOverlay: settings.gridOverlayDefault,
      gridStepPx: settings.gridStepPx,
      markLastAction: settings.markLastActionDefault,
      autoRoiZoom: settings.autoRoiZoomDefault,
      roiMaxHeight: settings.roiMaxHeight,
      asyncDebugFrames: settings.asyncDebugFrames,
      clampScroll: settings.clampScroll,
      debugDir: settings.debugDir,
      driver: this.driver,
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: this.ctx.apiKey,
      secretProvider: typeof this.ctx?.secret === 'function' ? name => this.ctx.secret(name) : undefined,
      apiKeyEnv: settings.apiKeyEnv,
      envFilePath: settings.envFilePath,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature,
      stepTimeoutMs: settings.stepTimeoutMs,
      maxFrameWidth: settings.maxFrameWidth,
      jpegQuality: settings.jpegQuality,
      minWindowWidth: settings.minWindowWidth,
      minWindowHeight: settings.minWindowHeight,
      autoActivateWindow: settings.autoActivateWindow,
      fetchImpl: this.fetchImpl,
    });

    return {
      ...res,
      stickerHint,
      targetChat: targetChat || null,
    };
  }

  async handleLocateText(args = {}) {
    const settings = this.refreshSettings();
    const mismatch = this._checkDriverArg(args, settings);
    if (mismatch) return { ...mismatch, matches: [] };

    const query = String(args.query ?? '').trim();
    if (!query) {
      return {
        ok: false,
        error: 'invalid_query',
        detail: 'query is required',
        matches: [],
      };
    }

    let parsedCrop;
    try {
      parsedCrop = parseCropRect(args.crop);
    } catch (err) {
      return {
        ok: false,
        error: 'invalid_crop',
        detail: err?.message || String(err),
        matches: [],
      };
    }

    const windowTitle = typeof args.windowTitle === 'string' && args.windowTitle.trim()
      ? args.windowTitle.trim()
      : settings.windowTitle;

    let probe;
    try {
      probe = await probeTargetWindow(this.driver, windowTitle, {
        display: settings.display,
        minWindowWidth: settings.minWindowWidth,
        minWindowHeight: settings.minWindowHeight,
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'window_probe_failed',
        windowTitle,
        error: err?.message || String(err),
        matches: [],
      };
    }

    const windowGeom = probe.windowGeom;
    if (!windowGeom) {
      return {
        ok: false,
        reason: probe.windowState === 'hidden_minimized' ? 'window_minimized' : 'window_not_found',
        windowState: probe.windowState,
        windowTitle,
        matches: [],
      };
    }

    const screenGeom = windowGeom.fullScreen
      ? { width: windowGeom.width, height: windowGeom.height }
      : null;

    let frame;
    try {
      frame = await this.driver.captureFrame({
        display: settings.display,
        windowGeom,
        screenGeom,
        maxWidth: settings.maxFrameWidth,
        jpegQuality: settings.jpegQuality,
        ...(parsedCrop ? { crop: parsedCrop.param, resample: 'lanczos' } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'capture_failed',
        windowTitle,
        error: err?.message || String(err),
        matches: [],
      };
    }

    const origWidth = Number(frame?.origWidth) > 0
      ? Number(frame.origWidth)
      : (Number(frame?.cropWidth) > 0 ? Number(frame.cropWidth) : frame.imageWidth);
    const origHeight = Number(frame?.origHeight) > 0
      ? Number(frame.origHeight)
      : (Number(frame?.cropHeight) > 0 ? Number(frame.cropHeight) : frame.imageHeight);

    const ocrRes = await locateTextInImage({
      imageBuffer: Buffer.from(typeof frame?.base64 === 'string' ? frame.base64 : '', 'base64'),
      screenWidth: frame?.screenWidth ?? screenGeom?.width ?? null,
      screenHeight: frame?.screenHeight ?? screenGeom?.height ?? null,
      crop: parsedCrop && !frame?.roiApplied ? parsedCrop.param : null,
      cropX: frame?.cropX ?? 0,
      cropY: frame?.cropY ?? 0,
      origWidth,
      origHeight,
      imageWidth: frame?.imageWidth ?? null,
      imageHeight: frame?.imageHeight ?? null,
      query,
      scale: args.scale,
      maxMatches: args.maxMatches,
      execFileImpl: this.ctx.execFileImpl,
      tempDir: this.ctx.tempDir,
    });

    if (!ocrRes.ok) {
      return ocrRes;
    }

    return {
      ...ocrRes,
      windowTitle,
      crop: parsedCrop ? [parsedCrop.x1, parsedCrop.y1, parsedCrop.x2, parsedCrop.y2] : null,
      frame: {
        imageWidth: frame?.imageWidth ?? null,
        imageHeight: frame?.imageHeight ?? null,
        cropX: frame?.cropX ?? 0,
        cropY: frame?.cropY ?? 0,
        origWidth,
        origHeight,
      },
    };
  }

  async handleObserveChange(args = {}) {
    const settings = this.refreshSettings();
    const mismatch = this._checkDriverArg(args, settings);
    if (mismatch) {
      return {
        ...mismatch,
        frameCount: 0,
        changedCount: 0,
        changedFrames: [],
        frameHashes: [],
        montagePath: null,
        summary: null,
      };
    }

    const windowTitle = typeof args.windowTitle === 'string' && args.windowTitle.trim()
      ? args.windowTitle.trim()
      : settings.windowTitle;

    let probe;
    try {
      probe = await probeTargetWindow(this.driver, windowTitle, {
        display: settings.display,
        minWindowWidth: settings.minWindowWidth,
        minWindowHeight: settings.minWindowHeight,
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'window_probe_failed',
        windowTitle,
        error: err?.message || String(err),
        frameCount: 0,
        changedCount: 0,
        changedFrames: [],
        frameHashes: [],
        montagePath: null,
        summary: null,
      };
    }

    const windowGeom = probe.windowGeom;
    if (!windowGeom) {
      return {
        ok: false,
        reason: probe.windowState === 'hidden_minimized' ? 'window_minimized' : 'window_not_found',
        windowState: probe.windowState,
        windowTitle,
        frameCount: 0,
        changedCount: 0,
        changedFrames: [],
        frameHashes: [],
        montagePath: null,
        summary: null,
      };
    }

    const screenGeom = windowGeom.fullScreen
      ? { width: windowGeom.width, height: windowGeom.height }
      : null;

    const controller = new AbortController();
    this._activeControllers.add(controller);
    try {
      return await observeFrameChanges({
        driver: this.driver,
        windowGeom,
        screenGeom,
        display: settings.display,
        count: args.count,
        intervalMs: args.intervalMs,
        crop: args.crop,
        prompt: args.prompt,
        savePath: args.savePath,
        debugDir: settings.debugDir,
        maxFrameWidth: settings.maxFrameWidth,
        jpegQuality: settings.jpegQuality,
        baseUrl: settings.baseUrl,
        model: settings.model,
        apiKey: this.ctx.apiKey,
        secretProvider: typeof this.ctx?.secret === 'function' ? name => this.ctx.secret(name) : undefined,
        apiKeyEnv: settings.apiKeyEnv,
        envFilePath: settings.envFilePath,
        stepTimeoutMs: settings.stepTimeoutMs,
        fetchImpl: this.fetchImpl,
        execFileImpl: this.ctx.execFileImpl,
        tempDir: this.ctx.tempDir,
        ...(this.ctx.observeSleepImpl ? { sleepImpl: this.ctx.observeSleepImpl } : {}),
        signal: controller.signal,
      });
    } finally {
      this._activeControllers.delete(controller);
    }
  }

  tools() {
    return TOOL_SPECS.map(spec => ({
      ...spec,
      handler: async args => {
        let res;
        try {
          if (spec.name === 'cua_status') {
            res = await this.handleStatus(args);
          } else if (spec.name === 'cua_act') {
            res = await this.handleAct(args);
          } else if (spec.name === 'cua_qq_send_sticker') {
            res = await this.handleQqSendSticker(args);
          } else if (spec.name === 'cua_locate_text') {
            res = await this.handleLocateText(args);
          } else if (spec.name === 'cua_observe_change') {
            res = await this.handleObserveChange(args);
          } else {
            throw new Error(`UNKNOWN_TOOL:${spec.name}`);
          }
        } catch (err) {
          res = {
            ok: false,
            reason: 'invalid_args',
            error: err?.message || String(err),
          };
        }
        return serializeToolOutcome(res);
      },
    }));
  }

  async start(host) {
    this.host = host || null;
    this.started = true;
    const settings = this.refreshSettings();
    this.runtimeProbe.apiKeyConfigured = this._hasApiKey(settings);
    try {
      const capabilities = await this.driver.probeCapabilities();
      this.runtimeProbe.toolsReady = capabilities.ok;
      this.runtimeProbe.missingTools = capabilities.missing;
    } catch {
      // non-blocking startup probe
    }
  }

  async stop() {
    this.started = false;
    this.host = null;
    for (const controller of this._activeControllers) {
      controller.abort(new Error('WORLD_STOPPED'));
    }
    this._activeControllers.clear();
    if (typeof this.driver?.disposeLocalOcr === 'function') {
      try {
        await this.driver.disposeLocalOcr();
      } catch {
        // non-fatal shutdown cleanup
      }
    }
  }
}

export default {
  id: ID,
  label: LABEL,
  defaults,
  preflight(ctx) {
    resolveSettings(ctx);
  },
  create(ctx) {
    return new FastCuaWorld(ctx);
  },
  describe: {
    tools: TOOL_SPECS.map(spec => ({
      ...spec,
      summary: TOOL_SUMMARIES[spec.name],
    })),
    events: [],
    prompts: [{ key: 'worlds.fast-cua.envPrompt', title: 'Fast CUA', role: 'envPrompt', content: ENV_PROMPT_TEMPLATE }],
  },
};

export { ID, LABEL, defaults, resolveSettings, TOOL_SPECS, TOOL_SUMMARIES };
