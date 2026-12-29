import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  clampMaxSteps,
  DEFAULT_API_KEY_ENV,
  DEFAULT_ASYNC_DEBUG_FRAMES,
  DEFAULT_AUTO_ACTIVATE_WINDOW,
  DEFAULT_AUTO_ROI_HEIGHT,
  DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX,
  DEFAULT_AUTO_ROI_WIDTH,
  DEFAULT_AUTO_ROI_ZOOM,
  DEFAULT_BASE_URL,
  DEFAULT_CLAMP_SCROLL,
  DEFAULT_DISPLAY,
  DEFAULT_GRID_OVERLAY,
  DEFAULT_GRID_STEP_PX,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MARK_LAST_ACTION,
  DEFAULT_MAX_FRAME_WIDTH,
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MIN_WINDOW_HEIGHT,
  DEFAULT_MIN_WINDOW_WIDTH,
  DEFAULT_MODEL,
  DEFAULT_OSCILLATION_WINDOW,
  DEFAULT_REPEAT_CLICK_LIMIT,
  DEFAULT_REPEAT_COORD_TOLERANCE_PX,
  DEFAULT_ROI_MAX_HEIGHT,
  DEFAULT_STEP_TIMEOUT_MS,
  normalizeChatCompletionsUrl,
} from './config.mjs';
import { canReuseOcrFrame, locateFastTarget, parseFastTarget } from './fast_target.mjs';
import { COORD_VERBS, DRAG_VERBS, PATH_VERBS, formatRilSummary, mapImageToScreen, parseRil } from './ril.mjs';

export const SYSTEM_PROMPT = [
  'You are a fast GUI action cerebellum. Output EXACTLY ONE RIL command and nothing else.',
  'Allowed commands:',
  '«click!x,y» «dblclick!x,y» «rightclick!x,y» «move!x,y» «drag!x1,y1,x2,y2» «path!x1,y1,x2,y2,...»',
  '«type!"text"» «key!Return» «scroll!dy» «wait!ms»',
  '«done!"reason"» «fail!"reason"»',
  'Coordinates x,y are pixel positions in the provided WxH image frame (top-left is 0,0).',
  'For «drag!x1,y1,x2,y2», press left mouse at (x1,y1), drag smoothly to (x2,y2), and release.',
  'For «path!x1,y1,x2,y2,x3,y3,...» (2 to 40 points), press left mouse at (x1,y1), trace smoothly through all points in one continuous stroke, and release.',
  'For «scroll!dy», dy is wheel notches in -10..10 (+down, -up; e.g. «scroll!3» or «scroll!-3», never pixels).',
  'Verify the target center before clicking, avoid repeating failed coordinates, and output «done!"..."» immediately once the goal is completed.',
  'If a pixel grid or previous-action marker (magenta=click/move, green->red=drag) is overlaid, read center coordinates from the ruler ticks and avoid missed points.',
  'If told the frame did not change, immediately adjust coordinates, try another action, or output «fail!"reason"».',
  'Do not explain or add markdown.',
].join('\n');

export function buildSystemPrompt({
  gridOverlay = false,
  markLastAction = false,
  roiActive = false,
  allowPath = false,
} = {}) {
  const verbs = allowPath
    ? '«click!x,y» «dblclick!x,y» «rightclick!x,y» «move!x,y» «drag!x1,y1,x2,y2» «path!x1,y1,...» «type!"text"» «key!Return» «scroll!dy» «wait!ms» «done!"..."» «fail!"..."»'
    : '«click!x,y» «dblclick!x,y» «type!"text"» «key!Return» «scroll!dy» «wait!ms» «done!"..."» «fail!"..."»';
  const lines = [
    'GUI action cerebellum. Output ONLY one RIL command, e.g. «click!x,y».',
    `Verbs: ${verbs}`,
    'x,y are integer pixels in the given WxH frame (top-left is 0,0); scroll dy is notches -10..10 (+down,-up).',
  ];
  if (allowPath) {
    lines.push('For «path!x1,y1,x2,y2,...» (2-40 pts), trace one continuous left-button stroke from first to last point.');
  }
  if (roiActive) {
    lines.push('ROI zoom: x,y are local to this zoomed frame; never default to frame center.');
  }
  if (gridOverlay) {
    lines.push('Grid: read top X and left Y ruler ticks and interpolate to target center; if just below a grid line, do not snap upward.');
  }
  if (markLastAction) {
    lines.push('Prev marker: magenta=click/move, green->red=drag; adjust away from missed points.');
  }
  lines.push('No explanation or markdown.');
  return lines.join('\n');
}

const REPEAT_GUARD_VERBS = new Set(['click', 'dblclick', 'rightclick', 'drag', 'path']);
const AUTO_ROI_CLICK_VERBS = new Set(['click', 'dblclick', 'rightclick']);
const RECENT_HISTORY_LIMIT = 4;

export function computeAutoRoiRect(
  screenPoint,
  {
    screenWidth = 0,
    screenHeight = 0,
    windowGeom = null,
    boxWidth = DEFAULT_AUTO_ROI_WIDTH,
    boxHeight = DEFAULT_AUTO_ROI_HEIGHT,
  } = {},
) {
  if (!screenPoint || !Number.isFinite(Number(screenPoint.x)) || !Number.isFinite(Number(screenPoint.y))) {
    return null;
  }
  const isWindowed = Boolean(
    windowGeom &&
    !windowGeom.fullScreen &&
    Number(windowGeom.width) > 0 &&
    Number(windowGeom.height) > 0,
  );
  const originX = isWindowed ? Math.round(Number(windowGeom.x) || 0) : 0;
  const originY = isWindowed ? Math.round(Number(windowGeom.y) || 0) : 0;
  const rawBoundW = isWindowed ? Math.round(Number(windowGeom.width)) : Math.round(Number(screenWidth) || 0);
  const rawBoundH = isWindowed ? Math.round(Number(windowGeom.height)) : Math.round(Number(screenHeight) || 0);
  if (rawBoundW < 8 || rawBoundH < 8) return null;

  const screenW = Math.round(Number(screenWidth) || 0);
  const screenH = Math.round(Number(screenHeight) || 0);
  const absMinX = isWindowed && screenW > 0 ? Math.max(0, originX) : originX;
  const absMinY = isWindowed && screenH > 0 ? Math.max(0, originY) : originY;
  const absMaxX = isWindowed && screenW > 0 ? Math.min(screenW, originX + rawBoundW) : originX + rawBoundW;
  const absMaxY = isWindowed && screenH > 0 ? Math.min(screenH, originY + rawBoundH) : originY + rawBoundH;
  const boundW = absMaxX - absMinX;
  const boundH = absMaxY - absMinY;
  if (boundW < 8 || boundH < 8) return null;

  const cropW = Math.min(Math.max(8, Math.round(Number(boxWidth) || DEFAULT_AUTO_ROI_WIDTH)), boundW);
  const cropH = Math.min(Math.max(8, Math.round(Number(boxHeight) || DEFAULT_AUTO_ROI_HEIGHT)), boundH);
  const cx = Math.round(Number(screenPoint.x));
  const cy = Math.round(Number(screenPoint.y));

  let sx1 = cx - Math.floor(cropW / 2);
  let sy1 = cy - Math.floor(cropH / 2);
  if (sx1 < absMinX) sx1 = absMinX;
  if (sy1 < absMinY) sy1 = absMinY;
  if (sx1 + cropW > absMaxX) sx1 = absMaxX - cropW;
  if (sy1 + cropH > absMaxY) sy1 = absMaxY - cropH;

  const sx2 = sx1 + cropW;
  const sy2 = sy1 + cropH;
  return {
    x: sx1 - originX,
    y: sy1 - originY,
    width: cropW,
    height: cropH,
    x1: sx1,
    y1: sy1,
    x2: sx2,
    y2: sy2,
    param: `${sx1},${sy1},${sx2},${sy2}`,
  };
}

const GENERIC_SECRET_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function redactSecrets(input, secretValue = '') {
  let text = typeof input === 'string' ? input : String(input ?? '');
  if (secretValue && secretValue.length >= 6) {
    text = text.split(secretValue).join('[REDACTED]');
  }
  text = text.replace(GENERIC_SECRET_RE, '[REDACTED]');
  text = text.replace(BEARER_RE, 'Bearer [REDACTED]');
  return text;
}

export function extractKeyFromEnvFile(envFilePath, varName = DEFAULT_API_KEY_ENV) {
  if (!envFilePath || !varName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
    return '';
  }
  try {
    const content = readFileSync(envFilePath, 'utf8');
    const re = new RegExp(`^\\s*(?:export\\s+)?${varName}\\s*=\\s*(.*)$`);
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = line.match(re);
      if (!m) continue;
      let val = m[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      } else {
        const commentIdx = val.indexOf(' #');
        if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
      }
      return val;
    }
    return '';
  } catch {
    return '';
  }
}

export function resolveApiKey({ apiKey, secretProvider, apiKeyEnv = DEFAULT_API_KEY_ENV, envFilePath = '', env = process.env } = {}) {
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  if (typeof secretProvider === 'function') {
    try {
      const provided = secretProvider(apiKeyEnv);
      if (typeof provided === 'string' && provided.trim()) return provided.trim();
    } catch {
      // ignore secret provider errors
    }
  }
  const fromEnv = env?.[apiKeyEnv];
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  if (envFilePath) {
    const fromFile = extractKeyFromEnvFile(envFilePath, apiKeyEnv);
    if (fromFile) return fromFile;
  }
  return '';
}

function coordsWithinTolerance(a, b, tolerancePx = DEFAULT_REPEAT_COORD_TOLERANCE_PX) {
  if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(b.x) || !Number.isFinite(b.y)) {
    return false;
  }
  return Math.hypot(a.x - b.x, a.y - b.y) <= tolerancePx;
}

function actionsMatchWithinTolerance(prevEntry, currEntry, tolerancePx = DEFAULT_REPEAT_COORD_TOLERANCE_PX) {
  if (!prevEntry?.action || !currEntry?.action) return false;
  if (prevEntry.action.type !== currEntry.action.type) return false;
  if (COORD_VERBS.has(currEntry.action.type)) {
    return coordsWithinTolerance(prevEntry.screenAction, currEntry.screenAction, tolerancePx)
      || coordsWithinTolerance(prevEntry.action, currEntry.action, tolerancePx);
  }
  if (DRAG_VERBS.has(currEntry.action.type) || PATH_VERBS.has(currEntry.action.type)) {
    return (
      coordsWithinTolerance(prevEntry.action, currEntry.action, tolerancePx) &&
      coordsWithinTolerance(
        { x: prevEntry.action.toX, y: prevEntry.action.toY },
        { x: currEntry.action.toX, y: currEntry.action.toY },
        tolerancePx,
      )
    );
  }
  return formatRilSummary(prevEntry.action) === formatRilSummary(currEntry.action);
}

function quantizeCoord(value, gridPx = DEFAULT_REPEAT_COORD_TOLERANCE_PX) {
  const step = Math.max(1, Math.round(gridPx));
  return Math.round(value / step) * step;
}

function normalizeActionSignature(action, gridPx = DEFAULT_REPEAT_COORD_TOLERANCE_PX) {
  if (!action || typeof action.type !== 'string') return '';
  if (COORD_VERBS.has(action.type)) {
    return `${action.type}:${quantizeCoord(action.x, gridPx)},${quantizeCoord(action.y, gridPx)}`;
  }
  if (DRAG_VERBS.has(action.type) || PATH_VERBS.has(action.type)) {
    return `${action.type}:${quantizeCoord(action.x, gridPx)},${quantizeCoord(action.y, gridPx)}->${quantizeCoord(action.toX, gridPx)},${quantizeCoord(action.toY, gridPx)}`;
  }
  if (action.type === 'key') return `key:${action.key}`;
  if (action.type === 'scroll') return `scroll:${action.dy}`;
  if (action.type === 'wait') return `wait:${action.ms}`;
  if (action.type === 'type') return `type:${action.text}`;
  return action.type;
}

function detectOscillation(history) {
  if (!Array.isArray(history) || history.length < 4) return null;
  const [a1, b1, a2, b2] = history.slice(history.length - 4);
  if (a1 && b1 && a1 !== b1 && a1 === a2 && b1 === b2) {
    return { a: a1, b: b1 };
  }
  return null;
}

function detectOscillationWarning(history) {
  if (!Array.isArray(history) || history.length < 3) return null;
  const [a1, b1, a2] = history.slice(history.length - 3);
  if (a1 && b1 && a1 !== b1 && a1 === a2) {
    return { a: a1, b: b1 };
  }
  return null;
}

function formatRepeatWarning(action) {
  if (!action) return '';
  const label = COORD_VERBS.has(action.type)
    ? `${action.type}!(${action.x},${action.y})`
    : formatRilSummary(action);
  return `WARNING: The previous action did not complete the goal. Do NOT repeat ${label}; choose a different coordinate/action or output «fail!"reason"».`;
}

function formatOscillationWarning(osc) {
  if (!osc) return '';
  return `WARNING: Possible A-B-A oscillation detected (${osc.a} <-> ${osc.b}). Do NOT return to ${osc.b}; change strategy or output «fail!"reason"».`;
}

function formatParseErrorHint(errorCode) {
  switch (errorCode) {
    case 'SCROLL_OUT_OF_BOUNDS':
    case 'INVALID_SCROLL':
      return 'use «scroll!dy» with wheel notches -10..10 (+down/-up)';
    case 'COORD_OUT_OF_BOUNDS':
    case 'INVALID_COORDS':
      return 'use integer x,y (or x1,y1,x2,y2 for drag) within frame WxH';
    case 'INVALID_STRING_ARG':
    case 'STRING_TOO_LONG':
      return 'quote string arg like «type!"text"»';
    case 'INVALID_KEY':
      return 'use key name like «key!Return» or «key!ctrl+v»';
    case 'WAIT_OUT_OF_BOUNDS':
    case 'INVALID_WAIT':
      return 'use «wait!ms» with 0..10000';
    case 'UNKNOWN_VERB':
      return 'use click/dblclick/rightclick/move/drag/path/type/key/scroll/wait/done/fail';
    case 'MULTIPLE_COMMANDS':
    case 'EXPECTED_SINGLE_LINE':
      return 'return exactly one single-line command';
    case 'EMPTY_OUTPUT':
    case 'MISSING_BANG':
    case 'UNTERMINATED_COMMAND':
    case 'INVALID_SYNTAX':
    case 'MISSING_ARG':
      return 'use format «verb!arg»';
    default:
      return 'output one valid «verb!arg» command';
  }
}

export function buildUserText({
  goal,
  windowTitle,
  frame,
  step,
  maxSteps,
  recent,
  repeatWarning = '',
  unchangedFrameNote = '',
  oscillationWarning = '',
  gridOverlay = false,
  gridStepPx = DEFAULT_GRID_STEP_PX,
  markLastAction = false,
  roiActive = false,
}) {
  const lines = [
    `Goal: ${goal}`,
    `Window: ${windowTitle || 'full-screen'} | Frame: ${frame.imageWidth}x${frame.imageHeight} | Step: ${step}/${maxSteps}`,
  ];
  if (roiActive) {
    lines.push(`Zoomed ROI view: coordinates x,y are local to this zoomed ${frame.imageWidth}x${frame.imageHeight} frame (auto-mapped to screen); do not default to frame center.`);
  }
  if (gridOverlay) {
    lines.push(`Coordinate grid overlay is active (${gridStepPx}px spacing; pixel labels on top/left edges); if a target sits just below a grid line, do not snap y upward.`);
  }
  if (markLastAction) {
    lines.push('Previous action marker is overlaid on the frame (magenta=click/move, green->red=drag).');
  }
  if (recent.length > 0) {
    lines.push('Recent actions:');
    for (const item of recent.slice(-RECENT_HISTORY_LIMIT)) {
      lines.push(`- ${item}`);
    }
    if (repeatWarning) {
      lines.push(repeatWarning);
    }
    if (unchangedFrameNote) {
      lines.push(unchangedFrameNote);
    }
    if (oscillationWarning) {
      lines.push(oscillationWarning);
    }
  }
  lines.push('Return exactly one RIL command now.');
  return lines.join('\n');
}

function extractAssistantText(payload) {
  const msg = payload?.choices?.[0]?.message?.content;
  if (typeof msg === 'string') return msg;
  if (Array.isArray(msg)) {
    return msg
      .filter(part => part && (part.type === 'text' || typeof part.text === 'string'))
      .map(part => part.text || '')
      .join('');
  }
  return '';
}

function addUsage(acc, usage) {
  if (!usage || typeof usage !== 'object') return;
  const p = Number(usage.prompt_tokens);
  const c = Number(usage.completion_tokens);
  const t = Number(usage.total_tokens);
  if (Number.isFinite(p)) acc.promptTokens += p;
  if (Number.isFinite(c)) acc.completionTokens += c;
  if (Number.isFinite(t)) acc.totalTokens += t;
  else if (Number.isFinite(p) || Number.isFinite(c)) {
    acc.totalTokens += (Number.isFinite(p) ? p : 0) + (Number.isFinite(c) ? c : 0);
  }
}

export function buildQqStickerGoal(stickerHint, targetChat = '') {
  const hint = String(stickerHint || '').trim();
  const chat = String(targetChat || '').trim();
  const parts = [];
  if (chat) {
    parts.push(`先确认当前聊天对象是「${chat}」，如不是则在左侧会话列表点击「${chat}」。`);
  }
  parts.push(
    `在 Linux QQ 聊天窗口发送一张匹配「${hint}」的表情包：` +
    '1) 点击输入框上方的表情图标打开表情面板；' +
    '2) 切换到收藏/常用表情包页签；' +
    `3) 点击最匹配「${hint}」的表情包发送；` +
    '4) 确认表情包已出现在聊天消息区后输出 «done!"sent"»。' +
    '不要发送纯文字替代表情包；若找不到匹配表情包则输出 «fail!"sticker_not_found"»。',
  );
  return parts.join('');
}

export async function probeTargetWindow(
  driver,
  windowTitle,
  {
    display = DEFAULT_DISPLAY,
    minWindowWidth = DEFAULT_MIN_WINDOW_WIDTH,
    minWindowHeight = DEFAULT_MIN_WINDOW_HEIGHT,
  } = {},
) {
  if (typeof driver?.probeWindowState === 'function') {
    const state = await driver.probeWindowState(windowTitle, {
      display,
      minWidth: minWindowWidth,
      minHeight: minWindowHeight,
    });
    const viewable = state?.viewable || null;
    const hidden = state?.hidden || null;
    const candidatesCount = Number.isFinite(state?.candidatesCount)
      ? state.candidatesCount
      : ((viewable ? 1 : 0) + (hidden ? 1 : 0));
    if (viewable) {
      return {
        windowState: 'viewable',
        windowGeom: viewable,
        hiddenWindowGeom: null,
        candidatesCount,
      };
    }
    if (hidden) {
      return {
        windowState: 'hidden_minimized',
        windowGeom: null,
        hiddenWindowGeom: hidden,
        candidatesCount,
      };
    }
    return {
      windowState: 'not_found',
      windowGeom: null,
      hiddenWindowGeom: null,
      candidatesCount,
    };
  }

  // Smooth fallback for custom stub drivers that only implement findWindowGeometry.
  const windowGeom = await driver.findWindowGeometry(windowTitle, {
    display,
    minWidth: minWindowWidth,
    minHeight: minWindowHeight,
  });
  if (windowGeom) {
    return {
      windowState: 'viewable',
      windowGeom,
      hiddenWindowGeom: null,
      candidatesCount: 1,
    };
  }
  return {
    windowState: 'not_found',
    windowGeom: null,
    hiddenWindowGeom: null,
    candidatesCount: 0,
  };
}

function createStepRecord(step, dryRun) {
  return {
    step,
    captureMs: 0,
    vlmMs: 0,
    actMs: 0,
    saveFrameMs: 0,
    stepTotalMs: 0,
    frameHash: null,
    rawOutput: null,
    action: null,
    screenAction: null,
    executed: false,
    dryRun,
  };
}

async function executeStep(driver, record, display, signal) {
  const start = Date.now();
  let res;
  try {
    res = await driver.executeAction(record.screenAction, { display, dryRun: record.dryRun, signal });
    record.executed = Boolean(res?.executed);
    if (res?.plannedArgs || res?.args) record.plannedArgs = res.plannedArgs || res.args;
    if (res?.method) record.method = res.method;
    return res;
  } finally {
    record.actMs = Number.isFinite(res?.actMs) ? res.actMs : Date.now() - start;
  }
}

export async function runCerebellumLoop(params = {}) {
  const tStart = Date.now();
  const { driver, fastTarget, display = DEFAULT_DISPLAY, windowTitle = 'QQ', signal } = params;
  const goalText = String(params.goal || '').trim();
  const base = {
    dryRun: Boolean(params.dryRun),
    maxSteps: clampMaxSteps(params.maxSteps, DEFAULT_MAX_STEPS),
    steps: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
  const invalid = (reason, error) => ({ ok: false, reason, error, ...base, totalMs: Date.now() - tStart });
  if (!goalText) return invalid('invalid_goal', 'goal is required');
  if (!driver) return invalid('missing_driver', 'X11 driver is required');

  const loop = { ...base, tStart, goalText, display, windowTitle };
  if (fastTarget === undefined) return runVisionLoop(params, loop);

  let target;
  try {
    target = parseFastTarget(fastTarget);
  } catch (err) {
    return invalid('invalid_fast_target', err.message);
  }
  if (signal?.aborted) return invalid('aborted', 'Action cancelled');
  if (target.fullScreen) loop.windowTitle = '';
  let pendingReusableFrame = null;
  const route = await locateFastTarget(driver, target, {
    windowTitle: loop.windowTitle,
    roi: params.roi,
    signal,
    ...(params.frameReuseTtlMs !== undefined ? { frameReuseTtlMs: params.frameReuseTtlMs } : {}),
    onReusableFrame: frameInfo => { pendingReusableFrame = frameInfo; },
  });
  const finish = outcome => ({
    ...base,
    windowTitle: loop.windowTitle,
    display,
    ...route,
    ...outcome,
    stepCount: base.steps.length,
    totalMs: Date.now() - tStart,
  });
  if (signal?.aborted) return finish({ ok: false, reason: 'aborted' });
  if (route.tier === 'vision') {
    if (target.maxTier < 3) return finish({ ok: false, reason: 'target_not_found', tier: null });
    const result = await runVisionLoop(params, loop, route, pendingReusableFrame);
    return { ...result, ...route };
  }

  // A hit is one complete screen-space action. Never retry through Vision
  // after dispatch, even when the bridge fails to acknowledge the action.
  const [x, y] = route.center;
  const record = createStepRecord(1, base.dryRun);
  record.action = { type: target.action, x, y };
  record.screenAction = record.action;
  base.steps.push(record);
  try {
    const res = await executeStep(driver, record, display, signal);
    if (res?.ok === false || (!base.dryRun && !record.executed)) {
      throw new Error(res?.error || 'Driver did not execute the action');
    }
  } catch (err) {
    record.error = redactSecrets(err?.message || String(err), params.apiKey);
    return finish({ ok: false, reason: signal?.aborted ? 'aborted' : 'action_failed', error: record.error });
  } finally {
    record.stepTotalMs = Date.now() - tStart;
  }
  return finish({ ok: true, reason: 'done', doneReason: base.dryRun ? 'action_planned' : 'action_executed' });
}

async function runVisionLoop(params, loop, route = null, initialReusableFrame = null) {
  const { tStart, goalText, windowTitle, display, dryRun, maxSteps, steps, usage } = loop;
  const {
    driver,
    baseUrl = DEFAULT_BASE_URL,
    model = DEFAULT_MODEL,
    apiKey: explicitApiKey,
    secretProvider,
    apiKeyEnv = DEFAULT_API_KEY_ENV,
    envFilePath = '',
    maxTokens = DEFAULT_MAX_TOKENS,
    temperature = 0,
    stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    maxFrameWidth = DEFAULT_MAX_FRAME_WIDTH,
    jpegQuality = DEFAULT_JPEG_QUALITY,
    minWindowWidth = DEFAULT_MIN_WINDOW_WIDTH,
    minWindowHeight = DEFAULT_MIN_WINDOW_HEIGHT,
    autoActivateWindow = DEFAULT_AUTO_ACTIVATE_WINDOW,
    saveDebugFrames = false,
    gridOverlay = DEFAULT_GRID_OVERLAY,
    gridStepPx = DEFAULT_GRID_STEP_PX,
    markLastAction = DEFAULT_MARK_LAST_ACTION,
    roi = null,
    upscale = undefined,
    roiMaxHeight = DEFAULT_ROI_MAX_HEIGHT,
    autoRoiZoom = DEFAULT_AUTO_ROI_ZOOM,
    autoRoiWidth = DEFAULT_AUTO_ROI_WIDTH,
    autoRoiHeight = DEFAULT_AUTO_ROI_HEIGHT,
    autoRoiRepeatDistancePx = DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX,
    compactPrompt = false,
    allowPath = false,
    asyncDebugFrames = DEFAULT_ASYNC_DEBUG_FRAMES,
    clampScroll = DEFAULT_CLAMP_SCROLL,
    debugDir = '',
    repeatClickLimit = DEFAULT_REPEAT_CLICK_LIMIT,
    repeatCoordTolerancePx = DEFAULT_REPEAT_COORD_TOLERANCE_PX,
    oscillationWindow = DEFAULT_OSCILLATION_WINDOW,
    fetchImpl = globalThis.fetch,
    signal,
  } = params;

  const safeRepeatLimit = Math.max(2, Math.round(Number(repeatClickLimit) || DEFAULT_REPEAT_CLICK_LIMIT));
  const safeRepeatTolerancePx = Number.isFinite(Number(repeatCoordTolerancePx)) && Number(repeatCoordTolerancePx) >= 0
    ? Number(repeatCoordTolerancePx)
    : DEFAULT_REPEAT_COORD_TOLERANCE_PX;
  const safeOscWindow = Math.max(4, Math.round(Number(oscillationWindow) || DEFAULT_OSCILLATION_WINDOW));
  const safeClampScroll = clampScroll !== false;
  const useAsyncDebugFrames = asyncDebugFrames !== false;
  const autoRoiEnabled = autoRoiZoom === true && !roi;
  const safeRoiMaxHeight = Math.min(1920, Math.max(256, Math.round(Number(roiMaxHeight) || DEFAULT_ROI_MAX_HEIGHT)));
  const safeAutoRoiWidth = Math.max(8, Math.round(Number(autoRoiWidth) || DEFAULT_AUTO_ROI_WIDTH));
  const safeAutoRoiHeight = Math.max(8, Math.round(Number(autoRoiHeight) || DEFAULT_AUTO_ROI_HEIGHT));
  const safeAutoRoiRepeatDistancePx = Number.isFinite(Number(autoRoiRepeatDistancePx)) && Number(autoRoiRepeatDistancePx) >= 0
    ? Number(autoRoiRepeatDistancePx)
    : DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX;
  const recent = [];
  const shouldSaveDebug = saveDebugFrames === true && typeof driver?.saveAnnotatedFrame === 'function';
  const debugRunId = shouldSaveDebug
    ? `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`
    : '';
  const pendingDebugSaves = [];
  let debugFramesDir = null;
  let debugFramesSaved = 0;

  let endpoint;
  try {
    endpoint = normalizeChatCompletionsUrl(baseUrl);
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid_base_url',
      error: redactSecrets(err?.message || String(err)),
      dryRun: Boolean(dryRun),
      maxSteps,
      steps,
      totalMs: Date.now() - tStart,
      usage,
    };
  }

  const apiKey = resolveApiKey({
    apiKey: explicitApiKey,
    secretProvider,
    apiKeyEnv,
    envFilePath,
  });
  if (!apiKey) {
    return {
      ok: false,
      reason: 'missing_api_key',
      error: 'Vision cerebellum API key is not configured',
      dryRun: Boolean(dryRun),
      maxSteps,
      steps,
      totalMs: Date.now() - tStart,
      usage,
    };
  }

  let windowGeom = null;
  let windowActivated = null;
  if (windowTitle) {
    let probe;
    try {
      probe = await probeTargetWindow(driver, windowTitle, {
        display,
        minWindowWidth,
        minWindowHeight,
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'window_probe_failed',
        windowTitle,
        error: redactSecrets(err?.message || String(err), apiKey),
        dryRun: Boolean(dryRun),
        maxSteps,
        steps,
        totalMs: Date.now() - tStart,
        usage,
      };
    }

    windowGeom = probe.windowGeom;
    if (!windowGeom && probe.hiddenWindowGeom) {
      const hiddenWindowGeom = probe.hiddenWindowGeom;
      if (dryRun) {
        return {
          ok: false,
          reason: 'window_minimized_dry_run',
          windowState: 'hidden_minimized',
          windowTitle,
          display,
          hiddenWindowGeom,
          plannedActivateArgs: ['windowactivate', hiddenWindowGeom.id],
          error: `Target window "${windowTitle}" (${hiddenWindowGeom.id}) is minimized; skipped activation in dryRun mode`,
          dryRun: true,
          maxSteps,
          steps,
          totalMs: Date.now() - tStart,
          usage,
        };
      }
      if (!autoActivateWindow) {
        return {
          ok: false,
          reason: 'window_minimized',
          windowState: 'hidden_minimized',
          windowTitle,
          display,
          hiddenWindowGeom,
          error: `Target window "${windowTitle}" (${hiddenWindowGeom.id}) is minimized and autoActivateWindow is false`,
          dryRun: false,
          maxSteps,
          steps,
          totalMs: Date.now() - tStart,
          usage,
        };
      }
      if (signal?.aborted) {
        return {
          ok: false,
          reason: 'aborted',
          windowState: 'hidden_minimized',
          windowTitle,
          display,
          hiddenWindowGeom,
          dryRun: false,
          maxSteps,
          steps,
          totalMs: Date.now() - tStart,
          usage,
        };
      }
      if (typeof driver.activateWindow !== 'function') {
        return {
          ok: false,
          reason: 'window_activate_failed',
          windowState: 'hidden_minimized',
          windowTitle,
          display,
          hiddenWindowGeom,
          error: 'Driver does not implement activateWindow',
          dryRun: false,
          maxSteps,
          steps,
          totalMs: Date.now() - tStart,
          usage,
        };
      }
      try {
        const actRes = await driver.activateWindow(hiddenWindowGeom.id, {
          display,
          dryRun: false,
          signal,
        });
        if (actRes && actRes.ok === false) {
          return {
            ok: false,
            reason: 'window_activate_failed',
            windowState: 'hidden_minimized',
            windowTitle,
            display,
            hiddenWindowGeom,
            error: redactSecrets(actRes.error || `Failed to activate window ${hiddenWindowGeom.id}`, apiKey),
            dryRun: false,
            maxSteps,
            steps,
            totalMs: Date.now() - tStart,
            usage,
          };
        }
        const reProbe = await probeTargetWindow(driver, windowTitle, {
          display,
          minWindowWidth,
          minWindowHeight,
        });
        if (!reProbe.windowGeom) {
          return {
            ok: false,
            reason: 'window_activate_failed',
            windowState: reProbe.windowState,
            windowTitle,
            display,
            hiddenWindowGeom: reProbe.hiddenWindowGeom || hiddenWindowGeom,
            error: `Target window "${windowTitle}" (${hiddenWindowGeom.id}) is still not viewable after activation`,
            dryRun: false,
            maxSteps,
            steps,
            totalMs: Date.now() - tStart,
            usage,
          };
        }
        windowGeom = reProbe.windowGeom;
        windowActivated = {
          id: windowGeom.id,
          title: windowGeom.title,
          width: windowGeom.width,
          height: windowGeom.height,
        };
      } catch (err) {
        return {
          ok: false,
          reason: signal?.aborted ? 'aborted' : 'window_activate_failed',
          windowState: 'hidden_minimized',
          windowTitle,
          display,
          hiddenWindowGeom,
          error: redactSecrets(err?.message || String(err), apiKey),
          dryRun: false,
          maxSteps,
          steps,
          totalMs: Date.now() - tStart,
          usage,
        };
      }
    } else if (!windowGeom) {
      return {
        ok: false,
        reason: 'window_not_found',
        windowState: 'not_found',
        windowTitle,
        error: `Target window matching "${windowTitle}" not found`,
        dryRun: Boolean(dryRun),
        maxSteps,
        steps,
        totalMs: Date.now() - tStart,
        usage,
      };
    }
  }

  const withActivation = (payload) => {
    const out = windowActivated ? { ...payload, windowActivated } : payload;
    if (shouldSaveDebug && debugFramesSaved > 0 && debugFramesDir) {
      return { ...out, debugFramesDir };
    }
    return out;
  };

  const finalize = async (payload) => {
    if (pendingDebugSaves.length > 0) {
      await Promise.allSettled(pendingDebugSaves);
    }
    return withActivation({ ...payload, totalMs: Date.now() - tStart });
  };

  let repeatAnchor = null;
  let repeatFrameHashes = [];
  let repeatClickCount = 0;
  let lastExecutedEntry = null;
  let lastExecutedFrameHash = null;
  let repeatWarning = '';
  const recentSigs = [];
  let prevExecutedClick = null;
  let pendingAutoRoi = null;
  let pendingReusableFrame = initialReusableFrame;

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) {
      return finalize({
        ok: false,
        reason: 'aborted',
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    }

    const tStep = Date.now();
    const stepRecord = createStepRecord(step, dryRun);
    const finishStep = () => {
      stepRecord.stepTotalMs = Date.now() - tStep;
      steps.push(stepRecord);
    };

    // 1. Capture frame
    let frame;
    let fullFrameHash = null;
    let autoRoiActive = null;
    if (autoRoiEnabled && pendingAutoRoi) {
      autoRoiActive = pendingAutoRoi;
      pendingAutoRoi = null;
    }
    const tCap = Date.now();
    try {
      const captureOpts = {
        display,
        windowGeom,
        maxWidth: maxFrameWidth,
        jpegQuality,
      };
      if (autoRoiActive) {
        captureOpts.roi = autoRoiActive.rect;
        captureOpts.upscale = true;
        captureOpts.maxHeight = safeRoiMaxHeight;
        captureOpts.gridOverlay = true;
        captureOpts.gridStepPx = gridStepPx;
        captureOpts.markLastAction = false;
        captureOpts.lastAction = null;
      } else {
        if (roi) {
          captureOpts.roi = roi;
          // Keep the same absolute screen crop used by OCR. The Windows
          // driver's roi.x/y input is relative to the window instead.
          if (route && roi.param) captureOpts.crop = roi.param;
          if (params.roiMaxHeight !== undefined) {
            captureOpts.maxHeight = safeRoiMaxHeight;
          }
        }
        if (upscale !== undefined) {
          captureOpts.upscale = Boolean(upscale);
        }
        if (gridOverlay || markLastAction) {
          captureOpts.gridOverlay = Boolean(gridOverlay);
          captureOpts.gridStepPx = gridStepPx;
          captureOpts.markLastAction = Boolean(markLastAction);
          captureOpts.lastAction = markLastAction ? (lastExecutedEntry?.action || null) : null;
        }
      }
      const candidateFrame = step === 1 ? pendingReusableFrame : null;
      pendingReusableFrame = null;
      const canReuse = Boolean(
        candidateFrame
        && !autoRoiActive
        && canReuseOcrFrame(
          candidateFrame,
          {
            windowGeom,
            windowTitle,
            roi: captureOpts.roi,
            crop: captureOpts.crop,
            maxWidth: captureOpts.maxWidth,
            maxHeight: captureOpts.maxHeight,
            upscale: captureOpts.upscale,
            gridOverlay: captureOpts.gridOverlay,
            markLastAction: captureOpts.markLastAction,
            lastAction: captureOpts.lastAction,
          },
          {
            nowMs: Date.now(),
            ...(params.frameReuseTtlMs !== undefined ? { ttlMs: params.frameReuseTtlMs } : {}),
          },
        ),
      );
      if (canReuse) {
        frame = {
          ...candidateFrame.frame,
          windowGeom: candidateFrame.frame.windowGeom ?? windowGeom,
        };
        stepRecord.captureMs = 0;
        stepRecord.frameReusedFromOcr = true;
        if (route) {
          route.timings_ms.frame_reused_from_ocr = true;
          if (!route.fallback_reasons.includes('frame_reused_from_ocr')) {
            route.fallback_reasons.push('frame_reused_from_ocr');
          }
        }
      } else {
        frame = await driver.captureFrame(captureOpts);
        stepRecord.captureMs = Number.isFinite(frame?.captureMs) ? frame.captureMs : (Date.now() - tCap);
      }
      const capturedHash = frame?.sha256 ? String(frame.sha256).slice(0, 16) : null;
      stepRecord.frameHash = capturedHash;
      if (!autoRoiActive) {
        fullFrameHash = capturedHash;
      }

      const isUnchangedTrigger = Boolean(
        autoRoiEnabled &&
        !autoRoiActive &&
        lastExecutedEntry &&
        AUTO_ROI_CLICK_VERBS.has(lastExecutedEntry.action?.type) &&
        prevExecutedClick &&
        lastExecutedFrameHash &&
        fullFrameHash &&
        fullFrameHash === lastExecutedFrameHash,
      );
      if (isUnchangedTrigger) {
        const zoomRect = computeAutoRoiRect(prevExecutedClick, {
          screenWidth: frame?.screenWidth || frame?.cropWidth || 0,
          screenHeight: frame?.screenHeight || frame?.cropHeight || 0,
          windowGeom: frame?.windowGeom ?? windowGeom,
          boxWidth: safeAutoRoiWidth,
          boxHeight: safeAutoRoiHeight,
        });
        if (zoomRect) {
          try {
            const zoomedFrame = await driver.captureFrame({
              display,
              windowGeom,
              maxWidth: maxFrameWidth,
              maxHeight: safeRoiMaxHeight,
              jpegQuality,
              roi: zoomRect,
              upscale: true,
              gridOverlay: true,
              gridStepPx,
              markLastAction: false,
              lastAction: null,
            });
            frame = zoomedFrame;
            stepRecord.captureMs += Number.isFinite(zoomedFrame?.captureMs) ? zoomedFrame.captureMs : 0;
            stepRecord.frameHash = zoomedFrame?.sha256 ? String(zoomedFrame.sha256).slice(0, 16) : stepRecord.frameHash;
            autoRoiActive = { rect: zoomRect, trigger: 'unchanged_frame' };
          } catch {
            // Fail-open: keep the already-captured full frame if zoom re-capture fails.
            autoRoiActive = null;
          }
        }
      }

      if (autoRoiActive) {
        stepRecord.autoRoiZoom = {
          trigger: autoRoiActive.trigger,
          roi: {
            x: autoRoiActive.rect.x,
            y: autoRoiActive.rect.y,
            width: autoRoiActive.rect.width,
            height: autoRoiActive.rect.height,
          },
        };
      }
    } catch (err) {
      stepRecord.captureMs = Date.now() - tCap;
      stepRecord.error = redactSecrets(err?.message || String(err), apiKey);
      finishStep();
      return finalize({
        ok: false,
        reason: 'capture_failed',
        error: stepRecord.error,
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    }

    // 2. Query vision cerebellum (stateless single-frame request)
    const effectiveRoiActive = Boolean(roi || autoRoiActive);
    const effectiveGridOverlay = Boolean(gridOverlay || autoRoiActive);
    const effectiveMarkLastAction = Boolean(markLastAction && !autoRoiActive);
    const hashForUnchangedCheck = fullFrameHash ?? stepRecord.frameHash;
    const unchangedFrameNote = (
      lastExecutedEntry &&
      lastExecutedEntry.action?.type !== 'wait' &&
      lastExecutedFrameHash &&
      hashForUnchangedCheck &&
      hashForUnchangedCheck === lastExecutedFrameHash
    )
      ? 'NOTE: Frame did not change after the last action; adjust coordinates, try another action, or output «done!»/«fail!».'
      : '';
    const pendingOsc = detectOscillationWarning(recentSigs);
    const oscillationWarning = pendingOsc ? formatOscillationWarning(pendingOsc) : '';
    const userText = buildUserText({
      goal: goalText,
      windowTitle,
      frame,
      step,
      maxSteps,
      recent,
      repeatWarning,
      unchangedFrameNote,
      oscillationWarning,
      gridOverlay: effectiveGridOverlay,
      gridStepPx,
      markLastAction: effectiveMarkLastAction,
      roiActive: effectiveRoiActive,
    });
    const activeSystemPrompt = compactPrompt
      ? buildSystemPrompt({
          gridOverlay: effectiveGridOverlay,
          markLastAction: effectiveMarkLastAction,
          roiActive: effectiveRoiActive,
          allowPath: Boolean(allowPath),
        })
      : SYSTEM_PROMPT;
    const reqBody = {
      model,
      max_tokens: maxTokens,
      temperature,
      messages: [
        { role: 'system', content: activeSystemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            {
              type: 'image_url',
              image_url: { url: `data:${frame.mimeType || 'image/jpeg'};base64,${frame.base64}` },
            },
          ],
        },
      ],
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error('STEP_TIMEOUT')), stepTimeoutMs);
    const onExternalAbort = () => controller.abort(signal.reason || new Error('ABORTED'));
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const tVlm = Date.now();
    let payload;
    try {
      if (route) route.vlmCalls += 1;
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(reqBody),
        signal: controller.signal,
      });
      stepRecord.vlmMs = Date.now() - tVlm;
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        const safeSnippet = redactSecrets(errBody.slice(0, 240), apiKey);
        stepRecord.httpStatus = resp.status;
        stepRecord.error = `HTTP ${resp.status}${safeSnippet ? `: ${safeSnippet}` : ''}`;
        finishStep();
        return finalize({
          ok: false,
          reason: resp.status === 429 ? 'vlm_rate_limited' : 'vlm_http_error',
          status: resp.status,
          error: stepRecord.error,
          windowTitle,
          display,
          dryRun: Boolean(dryRun),
          maxSteps,
          stepCount: steps.length,
          steps,
          usage,
        });
      }
      payload = await resp.json();
      addUsage(usage, payload?.usage);
    } catch (err) {
      stepRecord.vlmMs = Date.now() - tVlm;
      const isTimeout = err?.name === 'AbortError' || controller.signal.aborted;
      stepRecord.error = redactSecrets(err?.message || String(err), apiKey);
      finishStep();
      return finalize({
        ok: false,
        reason: isTimeout && !signal?.aborted ? 'vlm_timeout' : (signal?.aborted ? 'aborted' : 'vlm_error'),
        error: stepRecord.error,
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onExternalAbort);
    }

    const rawOutput = extractAssistantText(payload);
    stepRecord.rawOutput = redactSecrets(rawOutput, apiKey).slice(0, 200);

    // 3. Parse RIL command
    const parsed = parseRil(rawOutput, {
      width: frame.imageWidth,
      height: frame.imageHeight,
      clampScroll: safeClampScroll,
    });
    if (!parsed.ok) {
      const hint = formatParseErrorHint(parsed.errorCode);
      stepRecord.parseError = parsed.errorCode;
      stepRecord.parseHint = hint;
      stepRecord.error = redactSecrets(parsed.error, apiKey);
      finishStep();
      recent.push(`step${step}: invalid(${parsed.errorCode}) - ${hint}`);
      if (recent.length > RECENT_HISTORY_LIMIT) recent.shift();
      repeatAnchor = null;
      repeatFrameHashes = [];
      repeatClickCount = 0;
      lastExecutedEntry = null;
      lastExecutedFrameHash = null;
      repeatWarning = '';
      prevExecutedClick = null;
      pendingAutoRoi = null;
      recentSigs.push('');
      if (recentSigs.length > safeOscWindow) recentSigs.shift();
      continue;
    }

    const action = parsed.action;
    stepRecord.action = action;
    if (parsed.normalizedScrollFrom !== undefined) {
      stepRecord.normalizedScrollFrom = parsed.normalizedScrollFrom;
    }

    // 4. Map coordinates back to absolute X11 screen coordinates
    let screenAction = action;
    if (COORD_VERBS.has(action.type)) {
      const mapped = mapImageToScreen(action.x, action.y, {
        imageWidth: frame.imageWidth,
        imageHeight: frame.imageHeight,
        cropX: frame.cropX,
        cropY: frame.cropY,
        cropWidth: frame.cropWidth,
        cropHeight: frame.cropHeight,
        windowGeom: frame.windowGeom ?? windowGeom,
        screenWidth: frame.screenWidth,
        screenHeight: frame.screenHeight,
      });
      screenAction = { ...action, x: mapped.x, y: mapped.y };
      stepRecord.clamped = mapped.clamped;
    } else if (DRAG_VERBS.has(action.type)) {
      const mapCtx = {
        imageWidth: frame.imageWidth,
        imageHeight: frame.imageHeight,
        cropX: frame.cropX,
        cropY: frame.cropY,
        cropWidth: frame.cropWidth,
        cropHeight: frame.cropHeight,
        windowGeom: frame.windowGeom ?? windowGeom,
        screenWidth: frame.screenWidth,
        screenHeight: frame.screenHeight,
      };
      const mappedStart = mapImageToScreen(action.x, action.y, mapCtx);
      const mappedEnd = mapImageToScreen(action.toX, action.toY, mapCtx);
      screenAction = { ...action, x: mappedStart.x, y: mappedStart.y, toX: mappedEnd.x, toY: mappedEnd.y };
      stepRecord.clamped = Boolean(mappedStart.clamped || mappedEnd.clamped);
    } else if (PATH_VERBS.has(action.type)) {
      const mapCtx = {
        imageWidth: frame.imageWidth,
        imageHeight: frame.imageHeight,
        cropX: frame.cropX,
        cropY: frame.cropY,
        cropWidth: frame.cropWidth,
        cropHeight: frame.cropHeight,
        windowGeom: frame.windowGeom ?? windowGeom,
        screenWidth: frame.screenWidth,
        screenHeight: frame.screenHeight,
      };
      let anyClamped = false;
      const mappedPoints = (Array.isArray(action.points) ? action.points : []).map((pt) => {
        const m = mapImageToScreen(pt.x, pt.y, mapCtx);
        if (m.clamped) anyClamped = true;
        return { x: m.x, y: m.y };
      });
      const first = mappedPoints[0] || { x: action.x, y: action.y };
      const last = mappedPoints[mappedPoints.length - 1] || { x: action.toX, y: action.toY };
      screenAction = { ...action, points: mappedPoints, x: first.x, y: first.y, toX: last.x, toY: last.y };
      stepRecord.clamped = anyClamped;
    }
    stepRecord.screenAction = screenAction;

    // 4.5. Optional crosshair-annotated debug frame persistence (fail-open, non-blocking by default)
    if (shouldSaveDebug) {
      const startSaveDebugFrame = () => {
        const tSave = Date.now();
        let savePromise;
        try {
          savePromise = Promise.resolve(driver.saveAnnotatedFrame({
            frameBase64: frame.base64,
            action,
            imageWidth: frame.imageWidth,
            imageHeight: frame.imageHeight,
            step,
            runId: debugRunId,
            debugDir,
            jpegQuality,
          }));
        } catch (err) {
          savePromise = Promise.reject(err);
        }
        return savePromise
          .then((saveRes) => {
            if (saveRes?.ok && saveRes.path) {
              stepRecord.debugFramePath = saveRes.path;
              stepRecord.debugFrameAnnotated = Boolean(saveRes.annotated);
              debugFramesSaved += 1;
              if (!debugFramesDir) {
                debugFramesDir = dirname(saveRes.path);
              }
            }
          })
          .catch(() => {
            // Fail-open: never interrupt the cerebellum loop on debug artifact errors.
          })
          .finally(() => {
            stepRecord.saveFrameMs = Date.now() - tSave;
          });
      };

      if (useAsyncDebugFrames) {
        pendingDebugSaves.push(startSaveDebugFrame());
      } else {
        await startSaveDebugFrame();
      }
    }

    // 5. Circuit breaker: consecutive same/near click tolerance (independent of frameHash) + A-B-A-B oscillation
    const currEntry = { action, screenAction };
    const isTerminal = screenAction.type === 'done' || screenAction.type === 'fail';
    if (REPEAT_GUARD_VERBS.has(screenAction.type)) {
      const frameHash = String(frame.sha256 || '');
      if (repeatAnchor && actionsMatchWithinTolerance(repeatAnchor, currEntry, safeRepeatTolerancePx)) {
        repeatClickCount += 1;
        repeatFrameHashes.push(frameHash);
      } else {
        repeatAnchor = currEntry;
        repeatFrameHashes = [frameHash];
        repeatClickCount = 1;
      }
      if (repeatClickCount >= safeRepeatLimit) {
        const sameFrame = repeatFrameHashes.every(h => h === frameHash);
        const lastTransitionUnchanged = repeatFrameHashes.length >= 2
          && Boolean(frameHash)
          && repeatFrameHashes[repeatFrameHashes.length - 2] === frameHash;
        const sig = `${screenAction.type}:${screenAction.x},${screenAction.y}`;
        stepRecord.tripped = 'stuck_repeat_action';
        stepRecord.sameFrame = sameFrame;
        stepRecord.lastTransitionUnchanged = lastTransitionUnchanged;
        finishStep();
        return finalize({
          ok: false,
          reason: 'stuck_repeat_action',
          sameFrame,
          lastTransitionUnchanged,
          error: `Repeated ${sig} ${repeatClickCount} times within ${safeRepeatTolerancePx}px (sameFrame: ${sameFrame}, lastTransitionUnchanged: ${lastTransitionUnchanged})`,
          windowTitle,
          display,
          dryRun: Boolean(dryRun),
          maxSteps,
          stepCount: steps.length,
          steps,
          usage,
        });
      }
    } else {
      repeatAnchor = null;
      repeatFrameHashes = [];
      repeatClickCount = 0;
    }

    if (!isTerminal) {
      const normSig = normalizeActionSignature(action, safeRepeatTolerancePx);
      recentSigs.push(normSig);
      if (recentSigs.length > safeOscWindow) recentSigs.shift();
      const osc = detectOscillation(recentSigs);
      if (osc) {
        stepRecord.tripped = 'stuck_oscillation';
        finishStep();
        return finalize({
          ok: false,
          reason: 'stuck_oscillation',
          error: `Oscillation detected: ${osc.a} <-> ${osc.b} repeated (A-B-A-B)`,
          windowTitle,
          display,
          dryRun: Boolean(dryRun),
          maxSteps,
          stepCount: steps.length,
          steps,
          usage,
        });
      }
    }

    // 6. Terminal actions
    if (screenAction.type === 'done') {
      finishStep();
      return finalize({
        ok: true,
        reason: 'done',
        doneReason: redactSecrets(screenAction.reason, apiKey),
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    }

    if (screenAction.type === 'fail') {
      finishStep();
      return finalize({
        ok: false,
        reason: 'model_failed',
        failReason: redactSecrets(screenAction.reason, apiKey),
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    }

    // 7. Execute the action (or dry-run plan)
    try {
      await executeStep(driver, stepRecord, display, signal);
    } catch (err) {
      stepRecord.error = redactSecrets(err?.message || String(err), apiKey);
      finishStep();
      return finalize({
        ok: false,
        reason: 'action_failed',
        error: stepRecord.error,
        windowTitle,
        display,
        dryRun: Boolean(dryRun),
        maxSteps,
        stepCount: steps.length,
        steps,
        usage,
      });
    }

    finishStep();
    const coordNote = COORD_VERBS.has(screenAction.type)
      ? ` -> screen(${screenAction.x},${screenAction.y})`
      : ((DRAG_VERBS.has(screenAction.type) || PATH_VERBS.has(screenAction.type))
        ? ` -> screen(${screenAction.x},${screenAction.y})->(${screenAction.toX},${screenAction.toY})`
        : '');
    const normNote = parsed.normalizedScrollFrom !== undefined
      ? ` (normalized from ${parsed.normalizedScrollFrom})`
      : '';
    recent.push(`step${step}: ${formatRilSummary(action)}${coordNote}${normNote}`);
    if (recent.length > RECENT_HISTORY_LIMIT) recent.shift();
    if (lastExecutedEntry && actionsMatchWithinTolerance(lastExecutedEntry, currEntry, safeRepeatTolerancePx)) {
      repeatWarning = formatRepeatWarning(action);
    } else {
      repeatWarning = '';
    }
    if (autoRoiActive) {
      // Zoomed review step succeeded; revert to full-frame on the next step.
      if (AUTO_ROI_CLICK_VERBS.has(screenAction.type)) {
        prevExecutedClick = null;
      }
      pendingAutoRoi = null;
    } else if (AUTO_ROI_CLICK_VERBS.has(screenAction.type)) {
      const dist = prevExecutedClick
        ? Math.hypot(screenAction.x - prevExecutedClick.x, screenAction.y - prevExecutedClick.y)
        : Infinity;
      if (autoRoiEnabled && dist <= safeAutoRoiRepeatDistancePx) {
        const zoomRect = computeAutoRoiRect(screenAction, {
          screenWidth: frame?.screenWidth || frame?.cropWidth || 0,
          screenHeight: frame?.screenHeight || frame?.cropHeight || 0,
          windowGeom: frame?.windowGeom ?? windowGeom,
          boxWidth: safeAutoRoiWidth,
          boxHeight: safeAutoRoiHeight,
        });
        pendingAutoRoi = zoomRect ? { rect: zoomRect, trigger: 'repeat_click_24px' } : null;
      } else {
        pendingAutoRoi = null;
      }
      prevExecutedClick = { x: screenAction.x, y: screenAction.y, step };
    } else {
      prevExecutedClick = null;
      pendingAutoRoi = null;
    }
    lastExecutedEntry = currEntry;
    if (fullFrameHash !== null) {
      lastExecutedFrameHash = fullFrameHash;
    }
  }

  return finalize({
    ok: false,
    reason: 'max_steps_exceeded',
    error: `Reached maxSteps (${maxSteps}) without done/fail`,
    windowTitle,
    display,
    dryRun: Boolean(dryRun),
    maxSteps,
    stepCount: steps.length,
    steps,
    usage,
  });
}
